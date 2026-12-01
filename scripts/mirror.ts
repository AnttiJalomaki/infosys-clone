import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import mime from "mime";
import robotsParser from "robots-parser";
import {
  crawlLeaseMs,
  db,
  fileOf,
  finishCapture,
  lookup,
  queueWriter,
  renewCrawlLease,
  statistics,
  transaction,
} from "../src/mirror/db";
import { load } from "cheerio";
import { indexArticle, indexHtml, pdfText, removeArticle } from "../src/mirror/search-index";
import { archive, getResource, readText, requestSource, SourceError } from "../src/mirror/store";
import { asSource, downloadSource, keyFor, source } from "../src/mirror/urls";
import { indexCapturedMenus } from "../src/mirror/menu";
import { revisitAttachmentLinks } from "./attachments";
import { revisitPublishedNews } from "./feeds";
import { indexPageFileBatch } from "./page-files";
import { lastFileToCapture } from "../src/mirror/page-files";
import { queueManualStartPages, refreshSitemaps } from "./sitemaps";

const seeds = [
  "/",
  "/index.htm",
  "/index_en.htm",
  "/index.php",
  "/english.php",
  "/sitemap.xml",
  "/favicon.ico",
  "/english/default.htm",
  "/german/default.htm",
  "/english/content/button.htm",
  "/german/content/button.htm",
  "/english/menu/menu.php",
  "/german/menu/menu.php",
  "/content/1033/html/bkinfosys_intro.htm",
  "/content/1031/html/bkinfosys_intro.htm",
];
function seed() {
  transaction(() => {
    const enqueue = queueWriter();
    for (const key of seeds) enqueue.run(key, 0, key);
    queueManualStartPages();
  });
}

async function importTree(folder: string, dir = folder) {
  let total = 0;
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, item.name);
    if (item.isDirectory()) {
      total += await importTree(folder, absolute);
      continue;
    }
    if (!item.isFile()) continue;
    const relative = path
      .relative(folder, absolute)
      .split(path.sep)
      .map(encodeURIComponent)
      .join("/");
    const key = "/" + relative;
    const type = /\.(php|aspx?)$/i.test(key)
      ? "text/html"
      : mime.getType(item.name) || "application/octet-stream";
    await archive(key, createReadStream(absolute), type);
    total++;
  }
  return total;
}

const agent = "InfoSys-LocalMirror";
const day = 86_400_000;
function settingTime(key: string) {
  return Number(db().prepare("SELECT value FROM settings WHERE key=?").get(key)?.value || 0);
}
function setTime(key: string, value: number) {
  db().prepare("INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)").run(key, String(value));
}

function sourceBackoff(error: unknown, seconds: number) {
  if (error instanceof SourceError && [429, 503].includes(error.status)) {
    transaction(() => {
      const end = Date.now() + seconds * 1000;
      setTime("crawl-next", Math.max(settingTime("crawl-next"), end));
      setTime("crawl-backoff", Math.max(settingTime("crawl-backoff"), end));
    });
  }
}
async function rules(origin = source, reserved = false) {
  const url = new URL("/robots.txt", origin);
  const key = keyFor(url);
  const prior = lookup(key);
  const stale = !prior || Date.now() - Date.parse(prior.captured.replace(" ", "T") + "Z") > day;
  if (stale && !reserved) {
    const previous = prior && robotsParser(url.href, await readText(prior)).getCrawlDelay(agent);
    await reserveRequest(Math.max(1000, (previous || 5) * 1000));
  }
  const started = Date.now();
  const r = await getResource(key, false, stale);
  const parser = robotsParser(url.href, r.status === 200 ? await readText(r) : "");
  const delay = Math.max(1000, (parser.getCrawlDelay(agent) || 0) * 1000);
  if (stale)
    transaction(() => setTime("crawl-next", Math.max(started + delay, settingTime("crawl-next"))));
  return { parser, delay, at: Date.parse(r.captured.replace(" ", "T") + "Z"), fetched: stale };
}

function deferNextRequest(delay: number) {
  transaction(() => setTime("crawl-next", Math.max(Date.now() + delay, settingTime("crawl-next"))));
}

// Index refreshes and first contact with a second publication host share
// the same request clock as document captures.
async function reserveRequest(delay: number) {
  do {
    const at = transaction(() => {
      const next = Math.max(Date.now(), settingTime("crawl-next"));
      setTime("crawl-next", next + delay);
      return next;
    });
    await wait(Math.max(0, at - Date.now()));
  } while (settingTime("crawl-backoff") > Date.now());
}

async function updateIndex(robots: Awaited<ReturnType<typeof rules>>) {
  return refreshSitemaps(async (key) => {
    if (robots.parser.isAllowed(asSource(key).href, agent) === false)
      throw new Error("The source excludes sitemap " + key + " from crawling");
    await reserveRequest(robots.delay);
    try {
      return await requestSource(key);
    } catch (error) {
      sourceBackoff(error, Math.max(30, error instanceof SourceError ? error.retryAfter : 0));
      throw error;
    }
  });
}

// The timestamp and the queue lease are shared by all mirror processes.
// A terminated job can be resumed once its short lease expires.
function claim(delay: number, indexOnly: boolean, preferLastFile: boolean) {
  return transaction(() => {
    const sql = db();
    const now = Date.now();
    const last = settingTime("crawl-next");
    if (last > now) return { wait: last - now };
    const scope = indexOnly
      ? "AND (key='/sitemap.xml' OR key GLOB '/content/[0-9]*/sitemap*.xml')"
      : "";
    let next = sql
      .prepare(
        `SELECT key,attempts,priority FROM queue WHERE available<=? ${scope} ORDER BY priority, rowid LIMIT 1`,
      )
      .get(now);
    if (!next) {
      const row = sql.prepare(`SELECT min(available) AS at FROM queue WHERE 1=1 ${scope}`).get();
      return row?.at ? { wait: Math.min(60_000, Math.max(100, Number(row.at) - now)) } : {};
    }
    const leaseUntil = now + crawlLeaseMs;
    if (preferLastFile && !indexOnly && Number(next.priority) > 0)
      next = lastFileToCapture(now) ?? next;
    sql.prepare("UPDATE queue SET available=? WHERE key=?").run(leaseUntil, next.key);
    setTime("crawl-next", now + delay);
    const version = sql
      .prepare("SELECT version FROM revalidations WHERE key=?")
      .get(next.key)?.version;
    return {
      key: String(next.key),
      leaseUntil,
      attempts: Number(next.attempts),
      version: version ? String(version) : undefined,
    };
  });
}

type Claimed = Extract<ReturnType<typeof claim>, { key: string }>;

type Policy = Awaited<ReturnType<typeof rules>>;
async function capture(task: Claimed, policy: Policy | Promise<Policy>) {
  const target = asSource(task.key);
  const { key, attempts, version } = task;
  let lease = task.leaseUntil;
  const heartbeat = setInterval(() => {
    try {
      lease = renewCrawlLease(key, lease, version);
    } catch (error) {
      console.error("Could not renew the capture lease for", key, String(error));
    }
  }, crawlLeaseMs / 3);
  try {
    if ((await policy).parser.isAllowed(target.href, agent) === false) {
      transaction(() => {
        db().prepare("DELETE FROM revalidations WHERE key=?").run(key);
        db().prepare("DELETE FROM queue WHERE key=?").run(key);
      });
      return;
    }
    const r = await getResource(key, false, version || false);
    finishCapture(key);
    console.log(r.status, r.size, key);
  } catch (error) {
    const seconds = Math.max(
      Math.min(86400, 30 * 2 ** Math.min(attempts, 12)),
      error instanceof SourceError ? error.retryAfter : 0,
    );
    db()
      .prepare(
        `UPDATE queue SET attempts=attempts+1,available=?,error=? WHERE key=? AND available=?
        AND (SELECT version FROM revalidations WHERE key=queue.key) IS ?`,
      )
      .run(Date.now() + seconds * 1000, String(error), key, lease, version ?? null);
    sourceBackoff(error, seconds);
    console.error(String(error));
  } finally {
    clearInterval(heartbeat);
  }
}

async function crawl(indexOnly: boolean, limit: number, watch = false) {
  seed();
  const fullCrawl = !indexOnly && limit === Infinity;
  if (fullCrawl) {
    await indexCapturedMenus(readText);
    await revisitAttachmentLinks();
    await revisitPublishedNews();
  }
  let robots = await rules(),
    count = 0;
  let downloadRules: Awaited<ReturnType<typeof rules>> | undefined;
  async function downloadPolicy() {
    if (!downloadRules || Date.now() - downloadRules.at > day) {
      downloadRules = await rules(downloadSource, true);
      if (downloadRules.fetched) await reserveRequest(Math.max(robots.delay, downloadRules.delay));
    }
    if (downloadRules.delay > robots.delay) deferNextRequest(downloadRules.delay);
    return downloadRules;
  }
  let nextIndexCheck = settingTime("sitemaps-checked") + day;
  let checkWhenIdle = true;
  let backfillAt = fullCrawl ? 0 : Infinity;
  const transfers = new Set<Promise<void>>();
  while (count < limit) {
    if (transfers.size >= 4) await Promise.race(transfers);
    if (Date.now() - robots.at > day) robots = await rules();
    if (fullCrawl && Date.now() >= nextIndexCheck) {
      try {
        console.log("Published sitemap", JSON.stringify(await updateIndex(robots)));
        nextIndexCheck = Date.now() + day;
        checkWhenIdle = false;
      } catch (error) {
        console.error("Sitemap refresh:", String(error));
        nextIndexCheck = Math.max(Date.now() + 15 * 60_000, settingTime("crawl-backoff"));
      }
    }
    // Reserve every third start for the ordinary queue so large manuals
    // continue to fill in while single missing files open other articles.
    const task = claim(robots.delay, indexOnly, count % 3 !== 2);
    if (
      Date.now() >= backfillAt &&
      !("key" in task) &&
      (!("wait" in task) || Number(task.wait) > 200)
    ) {
      const more = await indexPageFileBatch();
      backfillAt = more ? 0 : Date.now() + 300_000;
      continue;
    }
    if ("wait" in task) {
      // A completed transfer can discover work before the next outstanding lease expires.
      const timer = new AbortController();
      try {
        await Promise.race([wait(task.wait, undefined, { signal: timer.signal }), ...transfers]);
      } finally {
        timer.abort();
      }
      continue;
    }
    if (!task.key) {
      if (transfers.size) {
        await Promise.race(transfers);
        continue;
      }
      if (fullCrawl && checkWhenIdle) {
        console.log(
          watch ? "Idle sitemap check" : "Closing sitemap check",
          JSON.stringify(await updateIndex(robots)),
        );
        checkWhenIdle = false;
        nextIndexCheck = Date.now() + day;
        continue;
      }
      if (!watch) break;
      // Chrome can discover a dependency after the last queued GET finishes.
      await wait(Math.min(30_000, Math.max(1000, nextIndexCheck - Date.now())));
      continue;
    }
    const policy = asSource(task.key).origin === downloadSource ? downloadPolicy() : robots;
    checkWhenIdle = true;
    const transfer = capture(task, policy).finally(() => transfers.delete(transfer));
    transfers.add(transfer);
    // Reserve the first download-host requests before claiming another start
    // slot. The subsequent file transfer can run alongside later requests.
    if (policy instanceof Promise) await policy.catch(() => {});
    count++;
  }
  await Promise.all(transfers);
}

const [command, arg, ...rest] = process.argv.slice(2);
switch (command) {
  case "snapshots": {
    const { collectPublicArchives } = await import("./public-archives");
    const totals = await collectPublicArchives();
    console.log(JSON.stringify(totals));
    if (totals.indexErrors) process.exitCode = 1;
    break;
  }
  case "check": {
    const blobs = db()
      .prepare("SELECT digest, min(size) AS lo, max(size) AS hi FROM resources GROUP BY digest")
      .all();
    let errors = 0,
      bytes = 0;
    for (const blob of blobs) {
      const digest = String(blob.digest);
      const hash = createHash("sha256");
      let size = 0;
      try {
        for await (const chunk of createReadStream(fileOf({ digest }))) {
          hash.update(chunk);
          size += chunk.length;
        }
        if (hash.digest("hex") !== digest || size !== Number(blob.lo) || size !== Number(blob.hi))
          throw new Error("Stored length or SHA-256 differs");
        bytes += size;
      } catch (error) {
        errors++;
        console.error(digest, String(error));
      }
    }
    console.log(JSON.stringify({ checkedBlobs: blobs.length, bytes, errors }));
    if (errors) process.exitCode = 1;
    break;
  }
  case "status":
    console.log(JSON.stringify(statistics(), null, 2));
    break;
  case "watch":
    if (arg) throw new Error("Expected watch without arguments");
    await crawl(false, Infinity, true);
    break;
  case "index":
  case "crawl": {
    if (arg && (arg !== "--limit" || !/^\d+$/.test(rest[0] || "")))
      throw new Error("Expected --limit <count>");
    if (command === "index" && !arg) {
      seed();
      console.log("Published sitemap", JSON.stringify(await updateIndex(await rules())));
    } else await crawl(command === "index", arg ? Number(rest[0]) : Infinity);
    console.log(JSON.stringify(statistics(), null, 2));
    break;
  }
  case "import": {
    if (!arg || !(await stat(arg)).isDirectory())
      throw new Error("Expected the web root of an extracted InfoSys export");
    console.log("Imported", await importTree(path.resolve(arg)), "files");
    seed();
    console.log(JSON.stringify(statistics(), null, 2));
    break;
  }
  case "reindex": {
    transaction(() => {
      const stale = db()
        .prepare(
          `SELECT key FROM indexed_articles WHERE key NOT IN
        (SELECT key FROM resources WHERE status=200 AND (type LIKE '%html%' OR type LIKE 'application/pdf%'))`,
        )
        .all();
      for (const row of stale) removeArticle(String(row.key));
    });
    const keys = db()
      .prepare(
        "SELECT key FROM resources WHERE key LIKE '/content/%' AND status=200 AND (type LIKE '%html%' OR type LIKE 'application/pdf%')",
      )
      .all();
    for (const row of keys) {
      const r = lookup(String(row.key));
      if (!r || r.status !== 200) continue;
      const indexIfCurrent = (write: () => void) =>
        transaction(() => {
          const current = lookup(r.key);
          if (current?.digest === r.digest && current.status === 200 && current.type === r.type)
            write();
        });
      if (r.type.startsWith("application/pdf")) {
        const pdf = await pdfText(fileOf(r), r.key);
        indexIfCurrent(() => indexArticle(r.key, pdf.title, pdf.body));
      } else if (r.type.includes("html")) {
        const $ = load(await readText(r));
        indexIfCurrent(() => indexHtml(r.key, $));
      }
    }
    console.log("Reindexed", keys.length, "local documents");
    break;
  }
  case "get": {
    for (const value of [arg, ...rest]) {
      const url = asSource(value);
      const r = await getResource(keyFor(url));
      console.log(r.status, r.digest, r.key);
    }
    break;
  }
  default:
    console.error(
      "bun run mirror index | crawl [--limit N] | watch | snapshots | status | check | reindex | import DIRECTORY | get /path ...",
    );
    process.exitCode = 2;
}

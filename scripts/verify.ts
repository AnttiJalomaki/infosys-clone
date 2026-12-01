import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import ts from "typescript";
import { setTimeout as wait } from "node:timers/promises";
import { chromium, type Frame, type Page } from "playwright-core";
import { compare, screenshot } from "./pixels";
import { DatabaseSync } from "node:sqlite";
import { db, lookup, queueWriter, transaction } from "../src/mirror/db";
import { loadErrorMarkup, observeErrorNavigation } from "./error-navigation";
import { rendersAsPage, responsePair } from "./responses";
import { originalResponses, signature } from "./reference";
import { checkVideos } from "./video";
import {
  anonymousSearchReference,
  asSource,
  attachment,
  keyFor,
  localPath,
  menuPath,
  source,
  siteUrl,
} from "../src/mirror/urls";

const args = process.argv.slice(2);
const has = (flag: string) => args.includes(flag);
const value = (flag: string, fallback: string) =>
  args.find((v) => v.startsWith(flag + "="))?.slice(flag.length + 1) || fallback;
const local = new URL(value("--local", "http://127.0.0.1:3080")).origin;
const [width, height] = value("--viewport", "1366x900").split("x").map(Number);
if (![width, height].every((x) => Number.isInteger(x) && x >= 100 && x <= 8192))
  throw new Error("Invalid viewport");
const all = has("--all"),
  warm = has("--warm"),
  save = has("--save");
const reference = value("--reference", all ? "archive" : "live");
if (!["archive", "live"].includes(reference))
  throw new Error("Expected --reference=archive or --reference=live");
const renderer = value("--renderer", "rgb");
if (!["rgb", "native"].includes(renderer))
  throw new Error("Expected --renderer=rgb or --renderer=native");
const directory = path.resolve(value("--out", "reports/visual"));
await mkdir(directory, { recursive: true });

const explicit = args.filter((v) => !v.startsWith("--"));
const samples = [
  "/",
  "/index.htm",
  "/content/1033/tcinfosys3/index.html",
  "/content/1031/ipcinfosys/index.html",
];
// Read one inventory snapshot while the separate crawler keeps writing.
function inventorySnapshot() {
  return transaction(() => {
    const sql = db();
    if (!sql.prepare("SELECT 1 FROM sitemap LIMIT 1").get())
      throw new Error("Import the source sitemaps first: bun run mirror index");
    const enqueue = queueWriter();
    for (const root of ["/", "/index.htm", "/index_en.htm"]) enqueue.run(root, 0, root);
    const count = (query: string) => Number(sql.prepare(query).get()!.n);
    return {
      paths: sql
        .prepare(
          "SELECT key FROM resources WHERE key NOT IN (SELECT key FROM revalidations) ORDER BY key",
        )
        .all()
        .map((row) => String(row.key)),
      sitemap: count("SELECT count(*) n FROM sitemap WHERE key NOT IN (SELECT key FROM resources)"),
      linked: count(`SELECT count(*) n FROM queue WHERE key NOT IN (SELECT key FROM sitemap)
        AND key NOT IN (SELECT key FROM resources)`),
      revalidation: count("SELECT count(*) n FROM revalidations JOIN resources USING(key)"),
    };
  });
}
const inventory = all ? inventorySnapshot() : undefined;
const paths = inventory?.paths ?? (explicit.length ? explicit : samples);
for (const key of paths) {
  const url = siteUrl(key);
  if (!key.startsWith("/") || !url) throw new Error("Expected an InfoSys path: " + key);
  if (reference === "live" && !anonymousSearchReference(url))
    throw new Error("Use verify:flows to test search terms against the local index");
}
const awaitingCapture = inventory
  ? inventory.sitemap + inventory.linked + inventory.revalidation
  : 0;

const headless = has("--headless") || (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY);
const browser = await chromium.launch({
  channel: "chrome",
  args: [
    ...(headless ? ["--enable-gpu"] : []),
    // Two renders of the same official SVG can differ when Chrome reuses
    // partially painted GPU tiles. Rasterize whole tiles on the CPU for both.
    ...(renderer === "rgb"
      ? [
          "--disable-yuv-image-decoding",
          "--disable-lcd-text",
          "--disable-gpu-rasterization",
          "--disable-partial-raster",
        ]
      : []),
  ],
  headless,
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
});
const profile = {
  viewport: { width, height },
  locale: "en-US",
  timezoneId: "Europe/Helsinki",
  deviceScaleFactor: 1,
  serviceWorkers: "block" as const,
};
const originContext = await browser.newContext(profile);
const raw = originalResponses(originContext, reference);
await raw.setup();
const cloneContext = await browser.newContext(profile);
const warmContext = warm ? await browser.newContext(profile) : undefined;
await cloneContext.route("**/*", async (route) => {
  const request = route.request();
  if (new URL(request.url()).origin !== local) return route.abort("internetdisconnected");
  const headers = { ...request.headers(), "x-infosys-offline": "1" };
  if (reference === "archive" && request.resourceType() === "image") {
    const response = await route.fetch({ headers, maxRedirects: 0 });
    try {
      return await route.fulfill({ response });
    } finally {
      await response.dispose();
    }
  }
  return route.continue({ headers });
});

function embeddedFrame(pathname: string) {
  if (menuPath.test(pathname)) return "frame_left";
  if (/^\/(?:english|german)\/content\/button\.htm$/i.test(pathname)) return "frame_top_right";
}
async function ready(page: Page, address: string) {
  if (reference === "live" && renderer === "rgb") {
    const session = await page.context().newCDPSession(page);
    await session.send("Network.enable");
    await session.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 20,
      downloadThroughput: 2_000_000,
      uploadThroughput: 2_000_000,
    });
  }
  const target = new URL(address);
  const name = embeddedFrame(target.pathname);
  if (name) {
    const home = target.pathname.startsWith("/german/") ? "/index.htm" : "/index_en.htm";
    await page.goto(target.origin + home, { waitUntil: "networkidle" });
    const pane = page.frame({ name });
    if (!pane) throw new Error("Missing host frame " + name);
    await pane.goto(address, { waitUntil: "commit" });
  }
  try {
    if (!name) await page.goto(address, { waitUntil: "commit", timeout: 45_000 });
  } catch (e) {
    if (!String(e).includes("ERR_ABORTED")) throw e;
  }
  await page.waitForLoadState("networkidle", { timeout: 45_000 });
  await Promise.all(
    page.frames().map((f) => f.evaluate(() => document.fonts.ready.then(() => undefined))),
  );
}
function content(page: Page, key: string) {
  const name = embeddedFrame(new URL(key, source).pathname);
  if (name && page.frame({ name })) return page.frame({ name })!;
  return page.frames().find((frame) => frame.name() === "main") || page.mainFrame();
}
async function linkedDownloads(frame: Frame, original: boolean) {
  const links = await frame.locator("a[href],area[href]").evaluateAll((nodes) => {
    const defaultTarget = document.querySelector("base[target]")?.getAttribute("target") || "";
    return nodes.flatMap((node) => {
      const href = (node as HTMLAnchorElement).href;
      if (typeof href !== "string" || !/\.[a-z0-9]{1,12}(?:[?#]|$)/i.test(href)) return [];
      return [
        {
          href,
          target: node.getAttribute("target") ?? defaultTarget,
          download: node.getAttribute("download"),
        },
      ];
    });
  });
  return links.flatMap(({ href, target, download }) => {
    if (!URL.canParse(href)) return [];
    const address = new URL(href);
    const remote = siteUrl(address.origin === local ? address.pathname + address.search : href);
    if (!remote || !attachment(remote)) return [];
    return [
      { key: keyFor(remote), href: original ? local + localPath(address) : href, target, download },
    ];
  });
}
async function documentLabel(frame: Frame) {
  return frame.evaluate(
    () =>
      document.title.trim() ||
      document.querySelector("h1,h2,.heading")?.textContent?.trim() ||
      document.body?.innerText?.trim().slice(0, 120) ||
      document.querySelector("img[alt]")?.getAttribute("alt") ||
      "",
  );
}
async function dimensions(frame: Frame) {
  return frame.evaluate(() => {
    const doc = document.scrollingElement || document.documentElement;
    return {
      width: doc.scrollWidth,
      height: doc.scrollHeight,
      viewW: innerWidth,
      viewH: innerHeight,
    };
  });
}
async function position(frame: Frame, x: number, y: number) {
  await frame.evaluate(
    async ([left, top]) => {
      scrollTo({ left, top, behavior: "instant" });
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    },
    [x, y],
  );
}
function offsets(total: number, visible: number) {
  if (visible < 1) throw new Error("The document frame has no visible area");
  const values = [0];
  for (let offset = visible; offset < total; offset += visible)
    values.push(Math.min(offset, total - visible));
  return values;
}
function watch(page: Page, origin: string) {
  const errors = new Set<string>();
  const documents = new Map<string, number>();
  const resourceKey = (address: string) => {
    if (address.startsWith(origin + "/")) return keyFor(new URL(address));
    const linked = origin === source && siteUrl(address);
    return linked ? keyFor(linked) : undefined;
  };
  page.on("response", (r) => {
    const key = resourceKey(r.url());
    if (!key) return;
    if (r.request().isNavigationRequest()) documents.set(key, r.status());
    if (r.status() >= 400) errors.add(r.status() + " " + key);
  });
  page.on("requestfailed", (r) => {
    const cause = r.failure()?.errorText || "unknown";
    if (cause !== "net::ERR_ABORTED") errors.add(cause + " " + (resourceKey(r.url()) ?? r.url()));
  });
  return { errors, documents };
}
async function pagePair(key: string, load = ready) {
  const ref = await originContext.newPage(),
    test = await cloneContext.newPage();
  const original = watch(ref, source),
    clone = watch(test, local);
  function missingSources() {
    const sources = Object.fromEntries(raw.trace(ref));
    const waitingFor = Object.keys(sources).filter((key) => !sources[key]);
    if (waitingFor.length) return { key, passed: false, waitingFor, sources };
  }
  try {
    await Promise.all([load(ref, source + key), load(test, local + key)]);
    const a = content(ref, key),
      b = content(test, key);
    const [da, dbox, ta, tb, expectedFiles, actualFiles] = await Promise.all([
      dimensions(a),
      dimensions(b),
      documentLabel(a),
      documentLabel(b),
      linkedDownloads(a, true),
      linkedDownloads(b, false),
    ]);
    const trace = raw.trace(ref);
    for (const { key: linked } of expectedFiles) {
      const file = lookup(linked);
      if (!file) queueWriter().run(linked, 6, linked);
      trace.set(linked, file ? signature(file) : "");
    }
    const incomplete = missingSources();
    if (incomplete) return incomplete;
    const expected = new URL(a.url()),
      actual = new URL(b.url());
    if (
      actual.origin !== local ||
      expected.origin !== source ||
      expected.pathname !== actual.pathname ||
      !ta.trim() ||
      ta !== tb ||
      ref.frames().length !== test.frames().length
    )
      throw new Error(
        "Frame or document mismatch: " + [expected.pathname, ta, actual.pathname, tb].join(" | "),
      );
    const geometry = JSON.stringify(da) === JSON.stringify(dbox);
    const originalVideos = await checkVideos(a);
    const localVideos = await checkVideos(b);
    const videosMatch = JSON.stringify(originalVideos) === JSON.stringify(localVideos);
    let differing = 0,
      tiles = 0;
    const label =
      key === "/"
        ? "home"
        : path.basename(key.split("?")[0]) +
          "-" +
          createHash("sha256").update(key).digest("hex").slice(0, 12);
    for (const y of offsets(da.height, da.viewH))
      for (const x of offsets(da.width, da.viewW)) {
        await Promise.all([position(a, x, y), position(b, x, y)]);
        const left = await screenshot(ref);
        const right = await screenshot(test);
        const { pixels, diff } = compare(left, right);
        differing += pixels;
        tiles++;
        if (pixels || save) {
          const name = path.join(directory, label + "-" + width + "x" + height + "-" + x + "-" + y);
          await Promise.all([
            writeFile(name + "-source.png", left),
            writeFile(name + "-local.png", right),
            diff ? writeFile(name + "-diff.png", diff) : rm(name + "-diff.png", { force: true }),
          ]);
        }
      }
    const missingAfterScroll = missingSources();
    if (missingAfterScroll) return missingAfterScroll;
    const missing = [...clone.errors].filter((e) => !original.errors.has(e));
    const linksMatch = JSON.stringify(expectedFiles) === JSON.stringify(actualFiles);
    const requested = keyFor(asSource(key));
    const statusMatches = [requested, keyFor(expected)].every((url) => {
      const status = original.documents.get(url);
      return (
        status !== undefined &&
        (status < 400 || status === 404 || status === 410) &&
        status === clone.documents.get(url)
      );
    });
    return {
      key,
      title: ta,
      geometry,
      tiles,
      sourceStatus: original.documents.get(requested),
      localStatus: clone.documents.get(requested),
      sources: Object.fromEntries(trace),
      differingPixels: differing,
      linkedDownloads: expectedFiles.length,
      ...(linksMatch ? {} : { linkDifference: { expected: expectedFiles, actual: actualFiles } }),
      ...(originalVideos.length || localVideos.length ? { videos: originalVideos } : {}),
      ...(videosMatch ? {} : { localVideos }),
      originalErrors: [...original.errors],
      missing,
      passed:
        geometry && !differing && !missing.length && statusMatches && linksMatch && videosMatch,
    };
  } catch (error) {
    const incomplete = missingSources();
    if (incomplete) return incomplete;
    throw error;
  } finally {
    await Promise.all([ref.close(), test.close()]);
  }
}

async function checkPage(key: string, status?: number) {
  if (status === 404 || status === 410) {
    if (warmContext) await observeErrorNavigation(warmContext, local + key);
    const [original, clone] = await Promise.all([
      observeErrorNavigation(originContext, source + key, raw.trace),
      observeErrorNavigation(cloneContext, local + key),
    ]);
    const { sources, ...sourceNavigation } = original;
    const localNavigation = { outcome: clone.outcome, steps: clone.steps, scripts: clone.scripts };
    const navigation = { original: sourceNavigation, local: localNavigation };
    const missing = Object.entries(sources)
      .filter(([, sig]) => !sig)
      .map(([url]) => url);
    if (missing.length) return { key, passed: false, waitingFor: missing, navigation };
    if (
      original.outcome === "limit" ||
      JSON.stringify(sourceNavigation) !== JSON.stringify(localNavigation)
    )
      return {
        key,
        passed: false,
        error: "Error document navigation differs or exceeds the observation limit",
        navigation,
      };
    if (original.outcome === "repeated") {
      const documents = [];
      const scripts = [];
      const addresses = new Set(original.steps.map((step) => step.url));
      const observed = [...addresses, ...original.scripts];
      if (observed.some((url) => !url.startsWith("/") || url.startsWith("//")))
        return { key, passed: false, error: "Error document left the site", navigation };
      for (const address of original.scripts) {
        const reply = await responsePair(address, local, reference, false);
        if (reply.waitingFor)
          return { key, passed: false, waitingFor: reply.waitingFor, navigation };
        const { sources: scriptSources, ...script } = reply;
        Object.assign(sources, scriptSources);
        scripts.push(script);
      }
      for (const address of addresses) {
        const reply = await responsePair(address, local, reference, false);
        const view = await pagePair(address, loadErrorMarkup);
        const missingView = "waitingFor" in view ? view.waitingFor : [];
        if (reply.waitingFor || missingView.length)
          return {
            key,
            passed: false,
            waitingFor: [...new Set([...(reply.waitingFor ?? []), ...missingView])],
            navigation,
          };
        const { sources: bodySources, ...body } = reply;
        const { sources: pageSources, ...markup } = view;
        Object.assign(sources, bodySources, pageSources);
        documents.push({ url: address, response: body, markup });
      }
      return {
        key,
        kind: "repeating-error-document",
        navigation,
        markupRendering: "scripts-disabled-during-load",
        documents,
        scripts,
        sources,
        passed:
          scripts.every((script) => script.passed) &&
          documents.every(({ response, markup }) => response.passed && markup.passed),
      };
    }
  } else if (warmContext) {
    const preload = await warmContext.newPage();
    try {
      await ready(preload, local + key);
    } finally {
      await preload.close();
    }
  }
  return pagePair(key);
}

const code = createHash("sha256");
async function hashSources(dir: string, includeAssets = false) {
  for (const name of (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const absolute = path.join(dir, name.name);
    if (name.isDirectory()) await hashSources(absolute, includeAssets);
    else if (includeAssets || name.name.endsWith(".ts"))
      code.update(absolute).update(await readFile(absolute));
  }
}
// Source captures have their own digest receipts. Changes to a collector which
// is never loaded by the comparison must not invalidate every Chrome result.
const checkedModules = new Set<string>();
async function hashChecker(file: string) {
  if (checkedModules.has(file)) return;
  checkedModules.add(file);
  const body = await readFile(file);
  code.update(file).update(body);
  const resolve = createRequire(path.resolve(file)).resolve;
  for (const { fileName } of ts.preProcessFile(body.toString(), true, true).importedFiles) {
    if (!fileName.startsWith(".")) continue;
    const child = path.relative(process.cwd(), resolve(fileName));
    if (child.startsWith("scripts" + path.sep)) await hashChecker(child);
  }
}
await hashSources("src");
await hashChecker(path.join("scripts", "verify.ts"));
await hashSources("public/search-ui", true);
code.update(await readFile("next.config.ts")).update(await readFile("package.json"));
const fingerprint = code
  .update(await readFile("bun.lock"))
  .update(browser.version())
  .update(reference)
  .update(renderer)
  .update(local)
  .digest("hex")
  .slice(0, 16);
const suite = width + "x" + height + "-" + fingerprint;
const log = path.join(directory, "checks-" + suite + ".jsonl");
const audit = new DatabaseSync(path.join(directory, "audit.sqlite"));
audit.exec(
  "PRAGMA journal_mode=WAL; PRAGMA busy_timeout=10000; CREATE TABLE IF NOT EXISTS checks(suite TEXT,key TEXT,passed INTEGER,sources TEXT,checked_at TEXT, PRIMARY KEY(suite,key))",
);
const prior = audit.prepare("SELECT passed,sources FROM checks WHERE suite=? AND key=?");
const record = audit.prepare("INSERT OR REPLACE INTO checks VALUES(?,?,?,?,?)");
const resumed = has("--resume") && reference === "archive";
let pass = 0,
  fail = 0,
  skipped = 0,
  waiting = 0;
try {
  for (const key of paths) {
    if (!browser.isConnected()) throw new Error("Chrome closed before the audit finished");
    const row = resumed && prior.get(suite, key);
    if (row) {
      const refs = JSON.parse(String(row.sources)) as Record<string, string>;
      const stillWaiting = !row.passed && refs[key] && Object.values(refs).includes("");
      if (
        (row.passed || stillWaiting) &&
        Object.entries(refs).every(([k, sig]) => {
          const r = lookup(k);
          return r ? signature(r) === sig : sig === "";
        })
      ) {
        if (row.passed) skipped++;
        else waiting++;
        continue;
      }
    }
    let item: {
      key: string;
      passed: boolean;
      sources?: Record<string, string>;
      waitingFor?: string[];
      error?: string;
    };
    try {
      const resource = lookup(keyFor(asSource(key)));
      item = rendersAsPage(key, resource)
        ? await checkPage(key, resource?.status)
        : await responsePair(key, local, reference, warm);
    } catch (error) {
      if (!browser.isConnected()) throw error;
      item = { key, passed: false, error: String(error) };
    }
    const { sources, ...publicItem } = item;
    const timestamp = new Date().toISOString();
    record.run(suite, key, Number(item.passed), JSON.stringify(sources || {}), timestamp);
    await writeFile(log, JSON.stringify({ checkedAt: timestamp, ...publicItem }) + "\n", {
      flag: "a",
    });
    console.log(JSON.stringify(publicItem));
    if (item.passed) pass++;
    else if (item.waitingFor) waiting++;
    else fail++;
    if (all && reference === "live") await wait(5000);
  }
} finally {
  await browser.close();
  audit.close();
}
const pending = awaitingCapture + waiting;
const summary = {
  reference,
  renderer,
  browser: browser.version(),
  viewport: profile.viewport,
  requested: paths.length + awaitingCapture,
  passed: pass,
  failed: fail,
  previouslyPassed: skipped,
  pending,
  ...(inventory
    ? {
        awaitingSitemapCapture: inventory.sitemap,
        awaitingLinkedCapture: inventory.linked,
        awaitingRevalidation: inventory.revalidation,
        awaitingPageDependencies: waiting,
      }
    : {}),
  log,
};
console.log(JSON.stringify(summary, null, 2));
await writeFile(path.join(directory, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
if (fail) process.exitCode = 1;
else if (pending) process.exitCode = 2;

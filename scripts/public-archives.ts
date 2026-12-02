import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { setTimeout as wait } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { dataDir, db, lookup } from "../src/mirror/db";
import { archive, SupersededSnapshot } from "../src/mirror/store";
import {
  publishedKey,
  fromWarc,
  fromWayback,
  isoTimestamp,
  maxRecord,
  type SnapshotRecord,
} from "./snapshot-records";

const cc = "https://data.commoncrawl.org/";
const cdx = "https://web.archive.org/cdx/search/cdx";
const cache = path.join(dataDir, "public-indexes");
const nextRequest = new Map<string, number>();
const backoff = new Map<string, number>();

async function download(url: string, range?: [number, number], raw = false) {
  const host = new URL(url).hostname;
  for (let attempt = 0; ; attempt++) {
    do {
      const when = Math.max(Date.now(), nextRequest.get(host) || 0, backoff.get(host) || 0);
      nextRequest.set(host, when + (host === "web.archive.org" ? 600 : 100));
      await wait(Math.max(0, when - Date.now()));
    } while ((backoff.get(host) || 0) > Date.now());
    const options = {
      redirect: "error" as const,
      signal: AbortSignal.timeout(45_000),
      decompress: !raw && !range,
      headers: {
        "user-agent": "InfoSys-LocalMirror/0.1 (+https://github.com/AnttiJalomaki/infosys-clone)",
        ...(range ? { range: "bytes=" + range.join("-") } : {}),
        ...(raw || range ? { "accept-encoding": "identity" } : {}),
      },
    };
    const response = await fetch(url, options);
    if ([429, 502, 503, 504].includes(response.status)) {
      const retry = response.headers.get("retry-after");
      const delay = Math.max(
        1000 * 2 ** attempt,
        retry && /^\d+$/.test(retry)
          ? Number(retry) * 1000
          : Date.parse(retry || "") - Date.now() || 0,
      );
      backoff.set(host, Math.max(backoff.get(host) || 0, Date.now() + delay));
      await response.body?.cancel();
      if (attempt < 2) continue;
    }
    if (response.status !== (range ? 206 : 200) || !response.body) {
      await response.body?.cancel();
      throw new Error("Archive HTTP " + response.status + " for " + url);
    }
    const span = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") || "");
    if (
      range &&
      (!span ||
        Number(span[1]) !== range[0] ||
        Number(span[2]) !== Math.min(range[1], Number(span[3]) - 1))
    ) {
      await response.body.cancel();
      throw new Error("Archive returned the wrong byte range");
    }
    if (Number(response.headers.get("content-length")) > maxRecord) {
      await response.body.cancel();
      throw new Error("Archive response exceeds the record limit");
    }
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > maxRecord) throw new Error("Archive response exceeds the record limit");
      chunks.push(Buffer.from(chunk));
    }
    if (range && length !== Number(span![2]) - range[0] + 1)
      throw new Error("Truncated archive range");
    return {
      data: Buffer.concat(chunks, length),
      headers: response.headers,
      total: span ? Number(span[3]) : length,
    };
  }
}

// The cluster index is sorted by SURT. Read the preceding compressed block
// (it may contain the first host record) and every block starting in the host.
async function commonCrawlIndex(collection: string): Promise<SnapshotRecord[]> {
  const base = cc + "cc-index/collections/" + collection + "/indexes/";
  const index = base + "cluster.idx";
  const prefix = "com,beckhoff,infosys)/";
  const size = (await download(index, [0, 511])).total;
  let low = 0,
    high = size;
  while (high - low > 32768) {
    const mid = Math.floor((low + high) / 2);
    const part = (await download(index, [mid, mid + 8191])).data;
    const first = part.indexOf(10) + 1,
      end = part.indexOf(10, first);
    if (!first || end < 0) throw new Error("Invalid Common Crawl cluster index");
    const key = part.subarray(first, end).toString().split("\t", 1)[0];
    if (key < prefix) low = mid + first;
    else high = mid + first;
  }
  const start = Math.max(0, low - 8192);
  let end = Math.min(size - 1, high + 16384);
  let lines: string[];
  for (;;) {
    const part = await download(index, [start, end]);
    lines = part.data.toString().split("\n");
    if (start) lines.shift();
    if (end < size - 1) lines.pop();
    if (end === size - 1 || lines.at(-1)! > prefix + "\uffff") break;
    end = Math.min(size - 1, end + 32768);
  }
  const prev = lines.filter((line) => line && line < prefix).at(-1);
  const blocks = [...(prev ? [prev] : []), ...lines.filter((line) => line.startsWith(prefix))];
  const records: SnapshotRecord[] = [];
  for (const line of blocks) {
    const [, name, offset, length] = line.split("\t");
    if (!/^cdx-\d+\.gz$/.test(name) || !/^\d+$/.test(offset) || !/^\d+$/.test(length))
      throw new Error("Invalid CDX block");
    const block = await download(base + name, [
      Number(offset),
      Number(offset) + Number(length) - 1,
    ]);
    for (const row of gunzipSync(block.data, { maxOutputLength: maxRecord })
      .toString()
      .split("\n")) {
      if (!row.startsWith(prefix)) continue;
      const separator = row.indexOf(" "),
        json = row.indexOf(" ", separator + 1);
      const item = JSON.parse(row.slice(json + 1));
      if (item.status === "200")
        records.push({
          url: item.url,
          timestamp: row.slice(separator + 1, json),
          digest: item.digest,
          filename: item.filename,
          offset: item.offset,
          length: item.length,
        });
    }
  }
  return records;
}

type PartialIndex = (records: SnapshotRecord[]) => Promise<void>;

// A ZipNum query returns only its first page by default. Import a verified
// first page even when the page-count endpoint or a later page is unavailable.
export async function readPublishedCdx(
  collection: string,
  wholeHost: boolean,
  partial: PartialIndex,
) {
  const base = new URL("https://index.commoncrawl.org/" + collection + "-index");
  base.searchParams.set(
    "url",
    wholeHost ? "infosys.beckhoff.com/*" : "infosys.beckhoff.com/content/*",
  );
  base.searchParams.set("output", "json");
  if (!wholeHost) {
    base.searchParams.set("filter", "status:200");
    base.searchParams.set("pageSize", "1");
  }
  const records: SnapshotRecord[] = [];
  async function readPage(page: number) {
    const url = new URL(base);
    if (page || !wholeHost) url.searchParams.set("page", String(page));
    const name = "cdx-" + collection + (wholeHost ? "-host-" : "-content-") + page;
    const rows = await cached(name, async () => {
      const body = (await download(url.href.replaceAll("*", "%2A"))).data.toString().trim();
      if (!body) throw new Error("Empty Common Crawl index page");
      const rows: SnapshotRecord[] = [];
      for (const line of body.split("\n")) {
        if (!line) continue;
        const item = JSON.parse(line);
        if (typeof item.url !== "string" || typeof item.timestamp !== "string")
          throw new Error("Invalid Common Crawl index record");
        if (item.status === "200" && item.filename && publishedKey(item)) rows.push(item);
      }
      return rows;
    });
    for (const row of rows) records.push(row);
  }
  try {
    if (wholeHost) await readPage(0);
    const count = new URL(base);
    count.searchParams.set("showNumPages", "true");
    const { pages } = JSON.parse((await download(count.href.replaceAll("*", "%2A"))).data.toString());
    if (!Number.isSafeInteger(pages) || pages < 0 || (!pages && records.length))
      throw new Error("Invalid Common Crawl page count");
    for (let page = wholeHost ? 1 : 0; page < pages; page++) await readPage(page);
  } catch (error) {
    if (records.length) await partial(records);
    throw error;
  }
  return records;
}

async function publishedIndex(collection: string, partial: PartialIndex) {
  try {
    return await commonCrawlIndex(collection);
  } catch (error) {
    console.warn(
      collection,
      "compressed index unavailable, checking the host CDX index:",
      String(error),
    );
  }
  try {
    return await readPublishedCdx(collection, true, partial);
  } catch (error) {
    console.warn(
      collection,
      "host CDX index incomplete, checking the content prefix:",
      String(error),
    );
  }
  return readPublishedCdx(collection, false, partial);
}

async function cached(name: string, get: () => Promise<SnapshotRecord[]>, maxAge = Infinity) {
  const file = path.join(cache, name + ".json");
  try {
    const saved = JSON.parse(await readFile(file, "utf8"));
    if (Date.now() - saved.at < maxAge && Array.isArray(saved.records))
      return saved.records as SnapshotRecord[];
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT")
      throw error;
  }
  const records = await get(),
    temp = file + "." + randomUUID();
  try {
    await writeFile(temp, JSON.stringify({ at: Date.now(), records }));
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
  return records;
}

async function waybackIndex(images = false) {
  const query = new URL(cdx);
  query.search = new URLSearchParams({
    url: "infosys.beckhoff.com/content/*",
    filter: "statuscode:200",
    from: "2010",
    pageSize: "8",
    showNumPages: "true",
  }).toString();
  if (images) query.searchParams.append("filter", "mimetype:image/.*");
  const result = (await download(query.href)).data.toString().trim();
  if (!/^\d+$/.test(result)) throw new Error("Invalid Wayback page count");
  query.searchParams.delete("showNumPages");
  query.searchParams.set("output", "json");
  const fields = images ? "timestamp,original,digest,mimetype" : "timestamp,original,digest";
  query.searchParams.set("fl", fields);
  const records: SnapshotRecord[] = [];
  for (let page = 0; page < Number(result); page++) {
    query.searchParams.set("page", String(page));
    const rows = JSON.parse((await download(query.href)).data.toString());
    if (!Array.isArray(rows) || rows[0]?.join(",") !== fields)
      throw new Error("Invalid Wayback index page");
    for (const [timestamp, url, digest, mime] of rows.slice(1))
      records.push({ timestamp, url, digest, mime });
  }
  return records;
}

export async function collectPublicImages() {
  if (process.env.INFOSYS_OFFLINE === "1") throw new Error("Image imports require a connection");
  await mkdir(cache, { recursive: true });
  const { importImages } = await import("./public-images");
  return importImages(await cached("wayback-images", () => waybackIndex(true), 86_400_000));
}

async function readRecord(record: SnapshotRecord, lastmod: string) {
  if (record.filename) {
    if (
      !/^crawl-data\/CC-MAIN-\d{4}-\d{2}\/segments\/[\d.]+\/warc\/CC-MAIN-[\d-]+\.warc\.gz$/.test(
        record.filename,
      ) ||
      !/^\d+$/.test(record.offset || "") ||
      !/^\d+$/.test(record.length || "")
    )
      throw new Error("Invalid WARC location");
    const offset = Number(record.offset),
      length = Number(record.length),
      url = cc + record.filename;
    if (!Number.isSafeInteger(offset + length) || length < 1 || length > maxRecord)
      throw new Error("Invalid WARC length");
    const { data } = await download(url, [offset, offset + length - 1]);
    return fromWarc(record, url + "#bytes=" + offset + "-" + (offset + length - 1), lastmod, data);
  }
  const url = "https://web.archive.org/web/" + record.timestamp + "id_/" + record.url;
  const { headers, data } = await download(url, undefined, true);
  return fromWayback(record, url, lastmod, headers, data);
}

export async function collectPublicArchives() {
  if (process.env.INFOSYS_OFFLINE === "1")
    throw new Error("Public archive acquisition requires a network connection");
  if (!db().prepare("SELECT 1 FROM sitemap LIMIT 1").get())
    throw new Error("Import the public sitemap first");
  await mkdir(cache, { recursive: true });
  const published = new Map(
    db()
      .prepare("SELECT key,lastmod FROM sitemap WHERE lastmod IS NOT NULL")
      .all()
      .map((row) => [String(row.key), String(row.lastmod)]),
  );
  const active = new Map<string, Promise<void>>();
  const totals = { imported: 0, skipped: 0, declined: 0, indexErrors: 0 };
  async function collect(records: SnapshotRecord[], workers: number, label: string) {
    const candidates = new Map<string, SnapshotRecord[]>();
    for (const record of records) {
      const key = publishedKey(record),
        date = key && published.get(key);
      if (!key || !date || isoTimestamp(record.timestamp).slice(0, 10) <= date || lookup(key))
        continue;
      if (!candidates.has(key)) candidates.set(key, []);
      candidates.get(key)!.push(record);
    }
    console.log(label, candidates.size, "eligible missing publications");
    const jobs = candidates.entries();
    const reasons = new Map<string, number>();
    await Promise.all(
      Array.from({ length: workers }, async () => {
        for (const [key, versions] of jobs) {
          while (active.has(key)) await active.get(key);
          if (lookup(key)) {
            totals.skipped++;
            continue;
          }
          const done = Promise.withResolvers<void>();
          active.set(key, done.promise);
          try {
            // A newer replay can be truncated or unavailable even when an older
            // response carries the same publication date. Check each distinct capture.
            const seen = new Set<string>();
            for (const record of versions.sort((a, b) => b.timestamp.localeCompare(a.timestamp))) {
              const id = record.timestamp + " " + record.url;
              if (seen.has(id)) continue;
              seen.add(id);
              let item: Awaited<ReturnType<typeof readRecord>>;
              try {
                item = await readRecord(record, published.get(key)!);
              } catch (error) {
                totals.declined++;
                const reason = String(error).split(" for https://")[0];
                reasons.set(reason, (reasons.get(reason) || 0) + 1);
                continue;
              }
              const saved = await archive(
                key,
                Readable.from([item.bytes]),
                item.type,
                200,
                null,
                undefined,
                undefined,
                item.snapshot,
              );
              if (
                db()
                  .prepare(
                    "SELECT 1 FROM public_snapshots WHERE key=? AND archive_url=? AND snapshot_digest=?",
                  )
                  .get(key, item.snapshot.archiveUrl, saved.digest)
              )
                totals.imported++;
              else totals.skipped++;
              if (totals.imported && totals.imported % 100 === 0)
                console.log("Public archive progress", JSON.stringify(totals));
              break;
            }
          } catch (error) {
            if (error instanceof SupersededSnapshot) totals.skipped++;
            else throw error;
          } finally {
            active.delete(key);
            done.resolve();
          }
        }
      }),
    );
    console.log(label, JSON.stringify(Object.fromEntries(reasons)));
  }
  async function attempt(label: string, work: () => Promise<void>) {
    try {
      await work();
    } catch (error) {
      totals.indexErrors++;
      console.error(label, String(error));
    }
  }
  await Promise.all([
    attempt("Wayback images", async () => {
      console.log("Public images", JSON.stringify(await collectPublicImages()));
    }),
    attempt("Wayback", async () => {
      await collect(await cached("wayback", waybackIndex, 86400000), 2, "Wayback");
    }),
    attempt("Common Crawl catalog", async () => {
      const collections = JSON.parse(
        (await download("https://index.commoncrawl.org/collinfo.json")).data.toString(),
      );
      const oldest = [...published.values()].sort()[0].slice(0, 4);
      for (const { id } of collections) {
        if (!/^CC-MAIN-\d{4}-\d{2}$/.test(id) || id.slice(8, 12) < oldest) continue;
        await attempt(id, async () => {
          const importRecords = (records: SnapshotRecord[]) => collect(records, 4, id);
          const records = await cached("publications-" + id, () =>
            publishedIndex(id, importRecords),
          );
          await importRecords(records);
        });
      }
    }),
  ]);
  return totals;
}

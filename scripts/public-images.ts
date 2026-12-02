import { readFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { db, fileOf } from "../src/mirror/db";
import { archive, SupersededSnapshot } from "../src/mirror/store";
import { source } from "../src/mirror/urls";
import { exportImages } from "./help-export";
import { isoTimestamp, maxRecord, sha1Base32, type SnapshotRecord } from "./snapshot-records";

const picture = /^\/content\/103[13]\/[\w-]+\/(?:images|safety)\/(?:[\w.-]+\/)*[\w.-]+\.(png|jpe?g|gif)$/i;
const media: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif" };

export function latestImages(records: SnapshotRecord[]) {
  const found = new Map<string, SnapshotRecord>();
  const conflicts = new Map<string, string>();
  for (const record of records) {
    if (!record.url.startsWith(source + "/") || !/^\d{14}$/.test(record.timestamp)) continue;
    const key = record.url.slice(source.length);
    if (!picture.test(key) || !Number.isFinite(Date.parse(isoTimestamp(record.timestamp)))) continue;
    const before = found.get(key);
    if (!before || record.timestamp > before.timestamp) found.set(key, record);
    else if (record.timestamp === before.timestamp &&
      (record.digest !== before.digest || record.mime !== before.mime)) conflicts.set(key, record.timestamp);
  }
  for (const [key, record] of found) {
    if (conflicts.get(key) === record.timestamp || !/^[A-Z2-7]{32}$/.test(record.digest) ||
      record.mime !== media[path.extname(key).slice(1).toLowerCase()]) found.delete(key);
  }
  return found;
}

export function matchesImage(bytes: Buffer, record: SnapshotRecord) {
  if (!bytes.length || bytes.length > maxRecord || sha1Base32(bytes) !== record.digest) return false;
  switch (record.mime) {
    case "image/png":
      return bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" &&
        bytes.subarray(-12).toString("hex") === "0000000049454e44ae426082";
    case "image/jpeg":
      return bytes.subarray(0, 3).toString("hex") === "ffd8ff" && bytes.subarray(-2).toString("hex") === "ffd9";
    case "image/gif":
      return /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString("ascii")) && bytes.at(-1) === 0x3b;
    default:
      return false;
  }
}

export async function importImages(records: SnapshotRecord[], openExport = exportImages) {
  const sql = db();
  const references = sql.prepare(
    "SELECT m.page,p.digest,s.lastmod FROM missing_files m JOIN page_files p ON p.page=m.page " +
    "JOIN resources r ON r.key=p.page AND r.digest=p.digest JOIN sitemap s ON s.key=p.page " +
    "WHERE m.file=? AND r.status=200 AND s.lastmod IS NOT NULL ORDER BY s.lastmod DESC,m.page",
  );
  const missing = new Map<string, {
    record: SnapshotRecord; page: string; digest: string; lastmod: string;
  }>();
  for (const [key, record] of latestImages(records)) {
    const book = key.slice(0, key.indexOf("/", "/content/1033/".length) + 1);
    const ref = references.all(key).find(({ page }) => String(page).startsWith(book));
    if (!ref || isoTimestamp(record.timestamp).slice(0, 10) <= String(ref.lastmod)) continue;
    missing.set(key, { record, page: String(ref.page), digest: String(ref.digest), lastmod: String(ref.lastmod) });
  }
  const totals = { eligible: missing.size, publisher: 0, helpExport: 0, pending: 0 };
  const names = new Set([...missing.keys()].map((key) => path.basename(key)));
  const peers = new Map<string, { key: string; digest: string }[]>();
  for (const row of sql.prepare(
    "SELECT r.key,r.digest FROM resources r LEFT JOIN public_snapshots s ON s.key=r.key " +
    "WHERE r.status=200 AND r.key GLOB '/content/*' AND r.type LIKE 'image/%' " +
    "AND (s.key IS NULL OR s.confirmed_at IS NOT NULL)",
  ).all()) {
    const key = String(row.key), name = path.basename(key);
    if (!names.has(name)) continue;
    if (!peers.has(name)) peers.set(name, []);
    peers.get(name)!.push({ key, digest: String(row.digest) });
  }
  async function accept(key: string, bytes: Buffer, witnessUrl: string) {
    const candidate = missing.get(key)!;
    const { record, page, digest, lastmod } = candidate;
    if (!matchesImage(bytes, record)) return false;
    const archiveUrl = "https://web.archive.org/web/" + record.timestamp + "id_/" + record.url;
    try {
      await archive(key, Readable.from([bytes]), record.mime!, 200, null, undefined, undefined, {
        sourceUrl: record.url, archiveUrl, snapshotAt: isoTimestamp(record.timestamp),
        payloadSha1: record.digest, image: { page, digest, lastmod, witnessUrl },
      });
    } catch (error) {
      if (!(error instanceof SupersededSnapshot)) throw error;
    }
    missing.delete(key);
    return !!sql.prepare("SELECT 1 FROM public_image_references WHERE key=? AND witness_url=?")
      .get(key, witnessUrl);
  }
  const contentHashes = new Map<string, string>();
  for (const [key, { record }] of missing) {
    for (const peer of peers.get(path.basename(key)) || []) {
      let hash = contentHashes.get(peer.digest);
      if (!hash) {
        hash = sha1Base32(await readFile(fileOf(peer)));
        contentHashes.set(peer.digest, hash);
      }
      if (hash !== record.digest) continue;
      if (await accept(key, await readFile(fileOf(peer)), source + peer.key)) totals.publisher++;
      break;
    }
  }
  if (missing.size) {
    const payload = await openExport([...missing.keys()]);
    for (const key of missing.keys()) {
      const file = await payload(key);
      if (file && await accept(key, file.bytes, file.url)) totals.helpExport++;
    }
  }
  totals.pending = missing.size;
  return totals;
}

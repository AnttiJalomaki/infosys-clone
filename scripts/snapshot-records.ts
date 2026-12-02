import { createHash } from "node:crypto";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import type { PublicSnapshot } from "../src/mirror/store";
import { keyFor, source } from "../src/mirror/urls";

export interface SnapshotRecord {
  url: string;
  timestamp: string;
  digest: string;
  mime?: string;
  filename?: string;
  offset?: string;
  length?: string;
}

export const maxRecord = 32 * 1024 * 1024;
const limit = { maxOutputLength: maxRecord };

export function publishedKey(record: SnapshotRecord) {
  if (!/^[A-Z2-7]{32}$/.test(record.digest) || !/^\d{14}$/.test(record.timestamp)) return;
  if (!URL.canParse(record.url)) return;
  const url = new URL(record.url);
  if (
    url.origin !== source ||
    url.username ||
    url.password ||
    url.hash ||
    !/^\/content\/103[13]\/.+\.(?:html?|zip|pdf)$/i.test(url.pathname) ||
    (url.search && (!/\.html?$/i.test(url.pathname) || !/^\?id=\d*$/.test(url.search)))
  )
    return;
  return keyFor(url);
}

export function isoTimestamp(date: string) {
  return date.replace(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/, "$1-$2-$3T$4:$5:$6Z");
}

export function sha1Base32(bytes: Buffer) {
  const digest = createHash("sha1").update(bytes).digest();
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let encoded = "",
    bits = 0,
    accumulator = 0;
  for (const byte of digest) {
    accumulator = (accumulator << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      encoded += alphabet[(accumulator >>> bits) & 31];
    }
  }
  return encoded;
}

function decodeContent(bytes: Buffer, encoding: string | null) {
  switch (encoding?.trim().toLowerCase()) {
    case undefined:
    case "":
    case "identity":
      return bytes;
    case "gzip":
    case "x-gzip":
      return gunzipSync(bytes, limit);
    case "deflate":
      return inflateSync(bytes, limit);
    case "br":
      return brotliDecompressSync(bytes, limit);
    default:
      throw new Error("Unsupported archive content encoding");
  }
}

// Keep the bytes after HTTP content decoding, exactly as the live collector does.
function publishedFile(
  record: SnapshotRecord,
  archiveUrl: string,
  lastmod: string,
  type: string | null,
  modified: string | null,
  bytes: Buffer,
) {
  const snapshotAt = isoTimestamp(record.timestamp);
  if (
    !modified ||
    !Number.isFinite(Date.parse(modified)) ||
    new Date(modified).toISOString().slice(0, 10) !== lastmod ||
    snapshotAt.slice(0, 10) <= lastmod
  )
    throw new Error("Publication date differs");
  const key = publishedKey(record);
  if (!key || !type) throw new Error("Missing publication path or media type");
  const media = type.split(";", 1)[0].trim().toLowerCase();
  if (/\.zip$/i.test(key)) {
    const directory = bytes.subarray(Math.max(0, bytes.length - 65557));
    const offset = directory.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
    if (
      !["application/zip", "application/x-zip-compressed", "application/octet-stream"].includes(
        media,
      ) ||
      !["504b0304", "504b0506"].includes(bytes.subarray(0, 4).toString("hex")) ||
      offset < 0 ||
      offset + 22 > directory.length ||
      offset + 22 + directory.readUInt16LE(offset + 20) !== directory.length
    )
      throw new Error("Invalid ZIP attachment");
  } else if (/\.pdf$/i.test(key)) {
    if (
      !["application/pdf", "application/octet-stream"].includes(media) ||
      bytes.subarray(0, 5).toString() !== "%PDF-" ||
      !bytes.subarray(-1024).includes("%%EOF")
    )
      throw new Error("Invalid PDF attachment");
  } else if (
    !["text/html", "application/xhtml+xml"].includes(media) ||
    !/<html\b/i.test(bytes.subarray(0, 8192).toString("latin1"))
  ) {
    throw new Error("Snapshot is not a complete HTML article");
  }
  const snapshot: PublicSnapshot = {
    sourceUrl: record.url,
    archiveUrl,
    snapshotAt,
    lastModified: modified,
    payloadSha1: record.digest,
  };
  return { bytes, type, snapshot };
}

export function fromWayback(
  record: SnapshotRecord,
  archiveUrl: string,
  lastmod: string,
  headers: Headers,
  wire: Buffer,
) {
  if (
    Date.parse(headers.get("memento-datetime") || "") !== Date.parse(isoTimestamp(record.timestamp))
  )
    throw new Error("Wayback returned a different capture");
  const decoded = decodeContent(wire, headers.get("content-encoding"));
  if (sha1Base32(wire) !== record.digest && sha1Base32(decoded) !== record.digest)
    throw new Error("Wayback payload digest differs");
  return publishedFile(
    record,
    archiveUrl,
    lastmod,
    headers.get("x-archive-orig-content-type") || headers.get("content-type"),
    headers.get("x-archive-orig-last-modified"),
    decoded,
  );
}

function message(buffer: Buffer) {
  const end = buffer.indexOf("\r\n\r\n");
  if (end < 0 || end > 64 * 1024) throw new Error("Missing archive response headers");
  const [line, ...fields] = buffer.subarray(0, end).toString("latin1").split("\r\n");
  const headers = new Headers();
  for (const field of fields) {
    const colon = field.indexOf(":");
    if (colon < 1) throw new Error("Invalid archive header");
    headers.append(field.slice(0, colon), field.slice(colon + 1).trim());
  }
  return { line, headers, body: buffer.subarray(end + 4) };
}

export function fromWarc(
  record: SnapshotRecord,
  archiveUrl: string,
  lastmod: string,
  compressed: Buffer,
) {
  const warc = message(gunzipSync(compressed, limit));
  const h = warc.headers,
    length = Number(h.get("content-length"));
  if (
    !/^WARC\/1\.[01]$/.test(warc.line) ||
    h.get("warc-type") !== "response" ||
    h.has("warc-truncated") ||
    h.get("warc-target-uri") !== record.url ||
    Date.parse(h.get("warc-date") || "") !== Date.parse(isoTimestamp(record.timestamp)) ||
    length <= 0 ||
    length !== warc.body.length - 4 ||
    !warc.body.subarray(length).equals(Buffer.from("\r\n\r\n"))
  )
    throw new Error("Wrong or incomplete WARC record");
  const block = warc.body.subarray(0, length);
  if (h.get("warc-block-digest") !== "sha1:" + sha1Base32(block))
    throw new Error("WARC block digest differs");
  const http = message(block);
  if (
    !/^HTTP\/[\d.]+ 200(?: |$)/.test(http.line) ||
    http.headers.has("transfer-encoding") ||
    (http.headers.has("content-length") &&
      Number(http.headers.get("content-length")) !== http.body.length) ||
    h.get("warc-payload-digest") !== "sha1:" + record.digest ||
    sha1Base32(http.body) !== record.digest
  )
    throw new Error("WARC response or payload digest differs");
  return publishedFile(
    record,
    archiveUrl,
    lastmod,
    http.headers.get("content-type"),
    http.headers.get("last-modified"),
    decodeContent(http.body, http.headers.get("content-encoding")),
  );
}

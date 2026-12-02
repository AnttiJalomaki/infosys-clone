import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  dataDir,
  db,
  fileOf,
  finishCapture,
  lookup,
  queueRevision,
  queueWriter,
  recordResource,
  sourceRevision,
  transaction,
  type Resource,
} from "./db";
import { indexArticle, pdfText, removeArticle } from "./search-index";
import { discover } from "./discover";
import { indexMenu } from "./menu";
import { articlePath, forgetPageFiles, resolvePageFile } from "./page-files";
import {
  anonymousSearchReference,
  asSource,
  documentPath,
  feedEncoding,
  keyFor,
  searchPage,
  siteUrl,
} from "./urls";

export const isText = (type: string) => /(?:^text\/|javascript|json|xml|svg\+xml)/i.test(type);
export function decode(bytes: Buffer, type: string, keepBom = false) {
  const hint =
    type.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] ||
    bytes
      .subarray(0, 2048)
      .toString("latin1")
      .match(/(?:charset|encoding)=["']?([\w-]+)/i)?.[1];
  try {
    return new TextDecoder(hint || "utf-8", { ignoreBOM: keepBom }).decode(bytes);
  } catch {
    return bytes.toString("utf8");
  }
}

export function readText(r: Resource, keepBom = false) {
  return readFile(fileOf(r)).then((bytes) => decode(bytes, r.type, keepBom));
}

export async function storeBlob(stream: Readable, inspect?: (file: string) => Promise<void>) {
  const tmpDir = path.join(dataDir, "tmp");
  await mkdir(tmpDir, { recursive: true });
  const tmpFile = path.join(tmpDir, randomUUID());
  try {
    const hash = createHash("sha256");
    let size = 0;
    const measure = new Transform({
      transform(chunk: Buffer, _, callback) {
        size += chunk.length;
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(stream, measure, createWriteStream(tmpFile, { flags: "wx" }));
    const digest = hash.digest("hex");
    const file = fileOf({ digest });
    await mkdir(path.dirname(file), { recursive: true });
    if (inspect) await inspect(tmpFile);
    await rename(tmpFile, file);
    return { digest, size };
  } finally {
    await rm(tmpFile, { force: true });
  }
}

export interface ImageReference {
  page: string;
  digest: string;
  lastmod: string;
  witnessUrl: string;
}

export type PublicSnapshot = {
  sourceUrl: string;
  archiveUrl: string;
  snapshotAt: string;
  payloadSha1: string;
} & ({ lastModified: string; image?: never } | { image: ImageReference; lastModified?: never });

export class SupersededSnapshot extends Error {}

export async function archive(
  key: string,
  stream: Readable,
  type: string,
  status = 200,
  location: string | null = null,
  version?: string,
  observedRevision?: string | null,
  snapshot?: PublicSnapshot,
) {
  let text: string | undefined;
  const blob = await storeBlob(stream, async (tmpFile) => {
    const errorPage =
      (status === 404 || status === 410) &&
      /html/i.test(type) &&
      documentPath.test(asSource(key).pathname);
    text =
      isText(type) && (status === 200 || errorPage)
        ? decode(await readFile(tmpFile), type)
        : undefined;
    if (status === 200 && text !== undefined && /html/i.test(type) && !text.trim())
      throw new Error("The origin returned an empty HTML document");
    if (
      status === 200 &&
      text &&
      /<title>\s*(?:access denied|just a moment|ERROR: The request could not be satisfied)/i.test(
        text,
      )
    )
      throw new Error("The origin returned an error document");
  });
  const pdf =
    status === 200 && key.startsWith("/content/") && type.startsWith("application/pdf")
      ? await pdfText(fileOf(blob), key)
      : undefined;
  return transaction(() => {
    let generation: string | undefined;
    if (snapshot) {
      const current = lookup(key);
      if (current) return current;
      const image = snapshot.image;
      const published = image
        ? db()
            .prepare(
              `SELECT s.lastmod FROM missing_files m JOIN page_files p ON p.page=m.page
               JOIN resources r ON r.key=p.page AND r.digest=p.digest
               JOIN sitemap s ON s.key=p.page
               WHERE m.file=? AND m.page=? AND p.digest=? AND r.status=200`,
            )
            .get(key, image.page, image.digest)
        : db().prepare("SELECT lastmod FROM sitemap WHERE key=?").get(key);
      const lastmod = image?.lastmod ?? new Date(snapshot.lastModified!).toISOString().slice(0, 10);
      const active = db()
        .prepare("SELECT 1 FROM queue WHERE key=? AND available>?")
        .get(key, Date.now());
      if (
        published?.lastmod !== lastmod ||
        snapshot.snapshotAt.slice(0, 10) <= lastmod ||
        active ||
        sourceRevision(key) ||
        db().prepare("SELECT 1 FROM revalidations WHERE key=?").get(key)
      )
        throw new SupersededSnapshot(key);
      generation = String(
        db().prepare("SELECT value FROM settings WHERE key='sitemaps-version'").get()?.value ??
          "0000000000000000",
      );
    }
    // A slower request from an earlier sitemap revision must not overwrite
    // a response already accepted for the newer revision.
    const superseded = version
      ? db().prepare("SELECT version FROM revalidations WHERE key=?").get(key)?.version !== version
      : observedRevision !== undefined && sourceRevision(key) !== observedRevision;
    if (superseded) {
      const current = lookup(key);
      if (current) return current;
    }
    const confirming =
      !snapshot && (version !== undefined || observedRevision !== undefined)
        ? db()
            .prepare(
              "SELECT snapshot_digest FROM public_snapshots WHERE key=? AND confirmed_at IS NULL",
            )
            .get(key)
        : undefined;
    const previous = lookup(key);
    recordResource({ key, status, type, location, ...blob });
    resolvePageFile(key, previous);
    if (articlePath.test(key) && (status !== 200 || !/html/i.test(type))) forgetPageFiles(key);
    indexMenu(key, status === 200 && /html/i.test(type) ? text : undefined, version);
    if (text !== undefined)
      discover(key, type, text, status, {
        version: confirming?.snapshot_digest === blob.digest ? undefined : version,
      });
    if (pdf) indexArticle(key, pdf.title, pdf.body);
    else if (key.startsWith("/content/") && (status !== 200 || !/html/i.test(type)))
      removeArticle(key);
    const destination =
      location && status >= 300 && status < 400 ? siteUrl(location, asSource(key)) : undefined;
    if (destination) {
      const target = keyFor(destination);
      if (version) queueRevision(target, version, 2);
      else queueWriter().run(target, 2, target);
    }
    finishCapture(key, version);
    if (snapshot && generation) {
      db()
        .prepare(
          `INSERT INTO public_snapshots
        (key,source_url,archive_url,snapshot_at,last_modified,payload_sha1,snapshot_digest)
        VALUES(?,?,?,?,?,?,?)`,
        )
        .run(
          key,
          snapshot.sourceUrl,
          snapshot.archiveUrl,
          snapshot.snapshotAt,
          // CDX records the image digest and MIME, without an HTTP Last-Modified header.
          snapshot.lastModified ?? "",
          snapshot.payloadSha1,
          blob.digest,
        );
      if (snapshot.image) {
        const { page, digest, lastmod, witnessUrl } = snapshot.image;
        db()
          .prepare("INSERT INTO public_image_references VALUES(?,?,?,?,?)")
          .run(key, page, digest, lastmod, witnessUrl);
      }
      // Check a stable sample against Beckhoff immediately. The rest keep a
      // live confirmation queued behind uncaptured articles and ahead of frames.
      queueRevision(key, generation, Number.parseInt(blob.digest.slice(0, 2), 16) < 4 ? 0 : 55);
    } else if (confirming) {
      db()
        .prepare(
          "UPDATE public_snapshots SET confirmed_at=CURRENT_TIMESTAMP,origin_digest=? WHERE key=?",
        )
        .run(blob.digest, key);
    }
    return lookup(key)!;
  });
}

export class Missing extends Error {}
export class SourceError extends Error {
  constructor(
    public status: number,
    public retryAfter: number,
    message: string,
  ) {
    super(message);
  }
}

const pending = new Map<string, Promise<Resource>>();
export async function getResource(
  key: string,
  offline = false,
  refresh: boolean | string = false,
): Promise<Resource> {
  const current = lookup(key);
  if (current && !refresh) return current;
  if (offline || process.env.INFOSYS_OFFLINE === "1")
    throw new Missing(
      current
        ? "Refresh requires the public site: " + key
        : "This resource has not been archived: " + key,
    );
  const version = typeof refresh === "string" ? refresh : undefined;
  const jobKey = version ? key + "\0" + version : key;
  const inFlight = pending.get(jobKey);
  if (inFlight) return inFlight;
  const job = fetchResource(key, version).finally(() => pending.delete(jobKey));
  pending.set(jobKey, job);
  return job;
}

const sourceIdleTimeout = 90_000;

export async function requestSource(key: string, signal = AbortSignal.timeout(sourceIdleTimeout)) {
  if (process.env.INFOSYS_OFFLINE === "1") throw new Missing("The archive is offline: " + key);
  const url = asSource(key);
  if (url.pathname.toLowerCase() === "/search/solrproxy.aspx")
    throw new Error("Suggestions are served exclusively by the local search index");
  const target = url.pathname.toLowerCase() === searchPage ? asSource(keyFor(url)) : url;
  if (!anonymousSearchReference(target))
    throw new Error("Search requests are served by the local index");
  const encoding = feedEncoding(key);
  const response = await fetch(target, {
    redirect: "manual",
    cache: "no-store",
    signal,
    headers: {
      "user-agent": "InfoSys-LocalMirror/0.1 (+https://github.com/AnttiJalomaki/infosys-clone)",
      ...(encoding ? { "accept-encoding": encoding } : {}),
    },
  });
  const { status, headers } = response;
  if ((status < 200 || status >= 400) && status !== 404 && status !== 410) {
    await response.body?.cancel();
    const retry = headers.get("retry-after");
    const retryAfter =
      retry && !/^\d+$/.test(retry) ? (Date.parse(retry) - Date.now()) / 1000 : Number(retry);
    throw new SourceError(
      status,
      Math.max(0, retryAfter || 0),
      "Origin returned HTTP " + status + " for " + key,
    );
  }
  return response;
}

export async function fetchResource(
  key: string,
  version?: string,
  idleTimeout = sourceIdleTimeout,
) {
  const observedRevision = version ? undefined : sourceRevision(key);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException("The source stopped sending data", "TimeoutError")),
    idleTimeout,
  );
  try {
    const response = await requestSource(key, controller.signal);
    const { headers, status } = response;
    timer.refresh();
    async function* chunks() {
      if (!response.body) return;
      const length = headers.get("content-length");
      const encoding = headers.get("content-encoding");
      let received = 0;
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        timer.refresh();
        received += chunk.length;
        yield chunk;
      }
      controller.signal.throwIfAborted();
      clearTimeout(timer);
      if ((!encoding || encoding === "identity") && length !== null && Number(length) !== received)
        throw new Error("Incomplete source response for " + key);
    }
    return await archive(
      key,
      Readable.from(chunks()),
      headers.get("content-type") || "application/octet-stream",
      status,
      headers.get("location"),
      version,
      observedRevision,
    );
  } finally {
    clearTimeout(timer);
  }
}

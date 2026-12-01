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
import {
  anonymousSearchReference,
  asSource,
  documentPath,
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

export async function archive(
  key: string,
  stream: Readable,
  type: string,
  status = 200,
  location: string | null = null,
  version?: string,
  observedRevision?: string | null,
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
    // A slower request from an earlier sitemap revision must not overwrite
    // a response already accepted for the newer revision.
    const superseded = version
      ? db().prepare("SELECT version FROM revalidations WHERE key=?").get(key)?.version !== version
      : observedRevision !== undefined && sourceRevision(key) !== observedRevision;
    if (superseded) {
      const current = lookup(key);
      if (current) return current;
    }
    recordResource({ key, status, type, location, ...blob });
    indexMenu(key, status === 200 && /html/i.test(type) ? text : undefined, version);
    if (text !== undefined) discover(key, type, text, status, { version });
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

export async function requestSource(key: string) {
  if (process.env.INFOSYS_OFFLINE === "1") throw new Missing("The archive is offline: " + key);
  const url = asSource(key);
  if (url.pathname.toLowerCase() === "/search/solrproxy.aspx")
    throw new Error("Suggestions are served exclusively by the local search index");
  const target = url.pathname.toLowerCase() === searchPage ? asSource(keyFor(url)) : url;
  if (!anonymousSearchReference(target))
    throw new Error("Search requests are served by the local index");
  const response = await fetch(target, {
    redirect: "manual",
    cache: "no-store",
    signal: AbortSignal.timeout(90_000),
    headers: {
      "user-agent": "InfoSys-LocalMirror/0.1 (+https://github.com/AnttiJalomaki/infosys-clone)",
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

async function fetchResource(key: string, version?: string) {
  const observedRevision = version ? undefined : sourceRevision(key);
  const response = await requestSource(key);
  const { status, headers } = response;
  const stream = response.body
    ? Readable.from(response.body as unknown as AsyncIterable<Uint8Array>)
    : Readable.from([]);
  return archive(
    key,
    stream,
    headers.get("content-type") || "application/octet-stream",
    status,
    headers.get("location"),
    version,
    observedRevision,
  );
}

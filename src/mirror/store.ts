import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { dataDir, db, fileOf, lookup, queueWriter, transaction, type Resource } from "./db";
import { indexArticle, pdfText, removeArticle } from "./search-index";
import { discover } from "./discover";
import { asSource, documentPath, keyFor, searchPage, siteUrl } from "./urls";

export const isText = (type: string) => /(?:^text\/|javascript|json|xml|svg\+xml)/i.test(type);
export function decode(bytes: Buffer, type: string) {
  const hint =
    type.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] ||
    bytes
      .subarray(0, 2048)
      .toString("latin1")
      .match(/(?:charset|encoding)=["']?([\w-]+)/i)?.[1];
  try {
    return new TextDecoder(hint || "utf-8").decode(bytes);
  } catch {
    return bytes.toString("utf8");
  }
}

export function readText(r: Resource) {
  return readFile(fileOf(r)).then((bytes) => decode(bytes, r.type));
}

export async function archive(
  key: string,
  stream: Readable,
  type: string,
  status = 200,
  location: string | null = null,
) {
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
    const errorPage =
      (status === 404 || status === 410) &&
      /html/i.test(type) &&
      documentPath.test(asSource(key).pathname);
    const text =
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
    await rename(tmpFile, file);
    const pdf =
      status === 200 && key.startsWith("/content/") && type.startsWith("application/pdf")
        ? await pdfText(file, key)
        : undefined;
    transaction(() => {
      db()
        .prepare(
          `INSERT OR REPLACE INTO resources(key,status,type,digest,size,location) VALUES(?,?,?,?,?,?)`,
        )
        .run(key, status, type, digest, size, location);
      if (text !== undefined) discover(key, type, text, status);
      if (pdf) indexArticle(key, pdf.title, pdf.body);
      else if (key.startsWith("/content/") && (status !== 200 || !/html/i.test(type)))
        removeArticle(key);
      const destination =
        location && status >= 300 && status < 400 ? siteUrl(location, asSource(key)) : undefined;
      if (destination) {
        const target = keyFor(destination);
        queueWriter().run(target, 2, target);
      }
      db().prepare("DELETE FROM queue WHERE key=?").run(key);
    });
    return lookup(key)!;
  } finally {
    await rm(tmpFile, { force: true });
  }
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
  refresh = false,
): Promise<Resource> {
  const current = lookup(key);
  if (current && !refresh) return current;
  if (offline || process.env.INFOSYS_OFFLINE === "1") {
    if (current) return current;
    throw new Missing("This resource has not been archived: " + key);
  }
  const inFlight = pending.get(key);
  if (inFlight) return inFlight;
  const job = fetchResource(key).finally(() => pending.delete(key));
  pending.set(key, job);
  return job;
}

async function fetchResource(key: string) {
  const url = asSource(key);
  if (url.pathname.toLowerCase() === "/search/solrproxy.aspx")
    throw new Error("Suggestions are served exclusively by the local search index");
  const target = url.pathname.toLowerCase() === searchPage ? asSource(keyFor(url)) : url;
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
  const stream = response.body
    ? Readable.from(response.body as unknown as AsyncIterable<Uint8Array>)
    : Readable.from([]);
  return archive(
    key,
    stream,
    headers.get("content-type") || "application/octet-stream",
    status,
    headers.get("location"),
  );
}

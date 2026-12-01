import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileOf, lookup, queueWriter, type Resource } from "../src/mirror/db";
import { rssReferences } from "../src/mirror/feeds";
import { localize } from "../src/mirror/response";
import { decode, getResource, isText } from "../src/mirror/store";
import {
  asSource,
  attachment,
  documentPath,
  downloadMount,
  downloadSource,
  feedEncoding,
  keyFor,
  localPath,
  siteUrl,
} from "../src/mirror/urls";
import { signature } from "./reference";

export function rendersAsPage(key: string, resource?: Resource) {
  const url = asSource(key);
  if (url.origin === downloadSource || feedEncoding(key)) return false;
  const { pathname } = url;
  if (!resource) return documentPath.test(pathname) || !pathname.includes(".");
  if (resource.status >= 300 && resource.status < 400) return false;
  return (
    /html/i.test(resource.type) &&
    !attachment(url) &&
    (resource.status === 200 || documentPath.test(pathname))
  );
}

function measureBytes(bytes: Buffer) {
  return {
    size: bytes.length,
    digest: createHash("sha256").update(bytes).digest("hex"),
  };
}

async function measureStream(response: Response) {
  const hash = createHash("sha256");
  let size = 0;
  if (response.body) {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      hash.update(chunk);
      size += chunk.length;
    }
  }
  return { size, digest: hash.digest("hex") };
}

// Bytes must be identical unless the application needs to rewrite same-site
// URLs. In that case compare the local response with the localized source text.
async function expectedBody(
  resource: Resource,
  live: Response | undefined,
  type: string,
  local: string,
) {
  if (isText(type) && !resource.key.startsWith(downloadMount + "/")) {
    const bytes = live ? Buffer.from(await live.arrayBuffer()) : await readFile(fileOf(resource));
    const original = decode(bytes, type, true);
    const rewritten = localize(original, type, local);
    const feed = rssReferences(resource.key, type, original);
    if (original !== rewritten)
      return {
        ...measureBytes(Buffer.from(rewritten)),
        type: type.split(";")[0] + "; charset=utf-8",
        feed,
      };
    return { ...(live ? measureBytes(bytes) : resource), type, feed };
  }
  return { ...(live ? await measureStream(live) : resource), type, feed: undefined };
}

export async function responsePair(key: string, local: string, reference: string, warm: boolean) {
  const upstream = asSource(key);
  const encoding = feedEncoding(key);
  const storedKey = encoding === "identity" ? key : keyFor(upstream);
  const resource = warm ? await getResource(storedKey) : lookup(storedKey);
  if (!resource) return { key, passed: false, waitingFor: [storedKey], sources: {} };
  const request = (url: string | URL, headers?: Record<string, string>) =>
    fetch(url, {
      headers: { "accept-encoding": encoding ?? "identity", ...headers },
      redirect: "manual",
      signal: AbortSignal.timeout(180000),
    });
  const live = reference === "live" ? await request(upstream) : undefined;
  const sourceStatus = live?.status ?? resource.status;
  const sourceType = live
    ? live.headers.get("content-type") || "application/octet-stream"
    : resource.type;
  const sourceLocation = live ? live.headers.get("location") : resource.location;
  const actual = await request(local + key.split("#", 1)[0], { "x-infosys-offline": "1" });
  const [expected, received] = await Promise.all([
    expectedBody(resource, live, sourceType, local),
    measureStream(actual),
  ]);
  const declaredSize = actual.headers.get("content-length");
  const variesByEncoding = (actual.headers.get("vary") || "")
    .toLowerCase().split(/\s*,\s*/).includes("accept-encoding");
  const file = !documentPath.test(upstream.pathname) && /\/[^/]+\.[^/.]+$/.test(upstream.pathname);
  const expectsSize = file && ![204, 304].includes(sourceStatus);
  const redirect = sourceStatus >= 300 && sourceStatus < 400;
  let locationMatches = true;
  if (redirect) {
    const src = sourceLocation && new URL(sourceLocation, upstream);
    const dst = actual.headers.get("location");
    const wanted = src && (siteUrl(src.href) ? local + localPath(src) : src.href);
    locationMatches = wanted === (dst && new URL(dst, local + key).href);
  }
  const kind = redirect
    ? "redirect"
    : sourceStatus >= 400
      ? "error"
      : attachment(upstream)
        ? "download"
        : "asset";
  const sources: Record<string, string> = {};
  if (reference === "archive") sources[storedKey] = signature(resource);
  const waitingFor: string[] = [];
  if (expected.feed) {
    const enqueue = queueWriter();
    for (const [target, priority] of expected.feed) {
      const saved = lookup(target);
      if (!saved) {
        waitingFor.push(target);
        enqueue.run(target, priority, target);
      } else if (reference === "archive") sources[target] = signature(saved);
    }
  }
  return {
    key,
    kind,
    ...(encoding ? { acceptEncoding: encoding } : {}),
    sourceStatus,
    localStatus: actual.status,
    ...(redirect ? { sourceLocation, localLocation: actual.headers.get("location") } : {}),
    sources,
    ...(expected.feed ? { feedTargets: expected.feed.size } : {}),
    ...(waitingFor.length ? { waitingFor } : {}),
    bytes: received.size,
    contentLength: declaredSize,
    sha256: received.digest,
    passed:
      !waitingFor.length &&
      (!encoding || variesByEncoding) &&
      sourceStatus === actual.status &&
      locationMatches &&
      (declaredSize === null ? !expectsSize : declaredSize === String(expected.size)) &&
      expected.digest === received.digest &&
      expected.size === received.size &&
      expected.type === actual.headers.get("content-type"),
  };
}

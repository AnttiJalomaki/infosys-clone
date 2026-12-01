import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { setTimeout as wait } from "node:timers/promises";
import { fileOf, lookup, queueWriter, type Resource } from "./db";
import { getResource, isText, Missing, readText, SourceError } from "./store";
import { navigation } from "./navigation";
import { navigationPriority } from "./menu";
import { searchResponse } from "./search";
import {
  asSource,
  attachment,
  downloadMount,
  downloadSource,
  feedEncoding,
  feedRequestKey,
  keyFor,
  localPath,
  siteUrl,
} from "./urls";

const sameHost =
  /(?:https?:)?\/\/(?:infosys\.beckhoff\.(?:com|de)|bkinfosys\.beckhoff\.com)(?=[/?#"')\s<]|$)/gi;
const publisherRoot = /(?:https?:)?\/\/download\.beckhoff\.com(?=\/download\/)/gi;
export function localize(text: string, type: string, origin: string) {
  if (!/(?:infosys|download)\.beckhoff\.(?:com|de)/i.test(text)) return text;
  const downloads = /download\.beckhoff\.com/i.test(text);
  function rewrite(markup: string) {
    const mapped = markup.replace(sameHost, () => origin);
    if (!downloads) return mapped;
    return mapped.replace(publisherRoot, (host, offset: number) => {
      // Quoted file names may contain a space or a parenthesis. Change only
      // the host prefix, preserving original escaping, query and fragment.
      const quote = mapped[offset - 1];
      const tail = mapped.slice(offset + host.length);
      const path = tail.split(quote === '"' || quote === "'" ? quote : /[\s"'<>)]+/, 1)[0];
      const url = siteUrl(host + path);
      return url?.origin === downloadSource && attachment(url) ? origin + downloadMount : host;
    });
  }
  if (/html/i.test(type)) {
    // Preserve visible technical text, listings, whitespace and the legacy doctype.
    return text.replace(
      /<script\b[^>]*>[\s\S]*?<\/script\s*>|<style\b[^>]*>[\s\S]*?<\/style\s*>|<(?:[^>"']|"[^"]*"|'[^']*')+>/gi,
      rewrite,
    );
  }
  return rewrite(text);
}

export const textResponse = (body: string, type = "text/html", status = 200) =>
  new Response(body, {
    status,
    headers: {
      "content-type": type.split(";")[0] + "; charset=utf-8",
      "content-length": String(Buffer.byteLength(body)),
      "cache-control": "no-store",
    },
  });

function storedResponse(r: Resource, request: Request) {
  const headers = new Headers({
    "content-type": r.type,
    etag: '"' + r.digest + '"',
    "accept-ranges": "bytes",
  });
  if (r.status === 200 && request.headers.get("if-none-match") === headers.get("etag"))
    return new Response(null, { status: 304, headers });
  let start = 0,
    end = r.size - 1,
    status = r.status;
  const ifRange = request.headers.get("if-range");
  const range =
    (!ifRange || ifRange === headers.get("etag")) &&
    request.headers.get("range")?.match(/^bytes=(\d*)-(\d*)$/);
  if (range && status === 200 && (range[1] || range[2])) {
    start = range[1] ? Number(range[1]) : Math.max(0, r.size - Number(range[2]));
    end = range[1] && range[2] ? Math.min(Number(range[2]), end) : end;
    if (start > end || start >= r.size)
      return new Response(null, {
        status: 416,
        headers: { "content-range": "bytes */" + r.size, "content-length": "0" },
      });
    status = 206;
    headers.set("content-range", `bytes ${start}-${end}/${r.size}`);
  }
  headers.set("content-length", String(end - start + 1));
  if (request.method === "HEAD" || !r.size) return new Response(null, { status, headers });
  const file = fileOf(r);
  // Chrome can decode a complete JPEG on the GPU and an incrementally
  // received JPEG on the CPU. They round some RGB values differently.
  // The public server delivers 16 KiB segments about 8 ms apart. Pace the
  // first segments so loopback also triggers incremental decoding.
  const incremental = status === 200 && r.type.startsWith("image/jpeg") && r.size > 32768;
  async function* jpeg() {
    const chunkSize = 16 * 1024;
    const prefixEnd = Math.min(end, 8 * chunkSize - 1);
    for await (const chunk of createReadStream(file, {
      start: 0,
      end: prefixEnd,
      highWaterMark: chunkSize,
    })) {
      await wait(8);
      yield chunk;
    }
    if (prefixEnd < end) yield* createReadStream(file, { start: prefixEnd + 1, end });
  }
  const stream = incremental ? Readable.from(jpeg()) : createReadStream(file, { start, end });
  return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array<ArrayBuffer>>, {
    status,
    headers,
  });
}

export async function serve(request: Request) {
  const url = new URL(request.url);
  const host = request.headers.get("host");
  if (host && /^[a-z0-9.:[\]-]+$/i.test(host)) url.host = host;
  const offline =
    request.headers.get("x-infosys-offline") === "1" || process.env.INFOSYS_OFFLINE === "1";
  try {
    // Next serves the bundled search assets before this catch-all. A missing
    // optional stylesheet image must never fall through to a public request.
    if (url.pathname.startsWith("/search-ui/")) return new Response(null, { status: 404 });
    const search = url.pathname.toLowerCase().startsWith("/search/");
    if (search) {
      const result = await searchResponse(request, url);
      if (result) return result;
    }
    if (request.method !== "GET" && request.method !== "HEAD")
      return new Response(null, {
        status: 405,
        headers: { allow: "GET, HEAD" },
      });
    const publisher =
      url.pathname === downloadMount || url.pathname.startsWith(downloadMount + "/");
    if (publisher && siteUrl(url.pathname + url.search)?.origin !== downloadSource)
      return new Response(null, { status: 404 });
    const key = feedRequestKey(keyFor(url), request.headers.get("accept-encoding"));
    const stored = lookup(key);
    const nav = !stored ? await navigation(url, offline) : undefined;
    if (nav !== undefined) {
      // Serve the captured tree immediately. The crawler can still record and
      // independently compare the publisher's response at this exact address.
      if (!offline) queueWriter().run(key, navigationPriority(key, 30), key);
      const localized = localize(nav, "text/html", url.origin);
      const result = textResponse(localized);
      const templateType = lookup(url.pathname)?.type;
      if (localized === nav && templateType && /;\s*charset=["']?utf-8\b/i.test(templateType))
        result.headers.set("content-type", templateType);
      return result;
    }
    const r = stored || (await getResource(key, offline || search));
    let response: Response | undefined;
    if (!publisher && isText(r.type) && ![204, 304].includes(r.status)) {
      const original = await readText(r, true);
      const rewritten = localize(original, r.type, url.origin);
      if (rewritten !== original) response = textResponse(rewritten, r.type, r.status);
    }
    response ??= storedResponse(r, request);
    if (feedEncoding(key)) response.headers.set("vary", "Accept-Encoding");
    if (r.location && r.status >= 300 && r.status < 400) {
      const target = new URL(r.location, asSource(r.key));
      response.headers.set("location", siteUrl(target.href) ? localPath(target) : target.href);
    }
    return response;
  } catch (error) {
    if (error instanceof Missing) return textResponse(error.message, "text/plain", 503);
    console.error("[InfoSys]", error instanceof Error ? error.message : String(error));
    return textResponse(
      "Could not read the InfoSys resource.",
      "text/plain",
      error instanceof SourceError ? error.status : 502,
    );
  }
}

import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { setTimeout as wait } from "node:timers/promises";
import { fileOf, lookup, type Resource } from "./db";
import { getResource, isText, Missing, readText, SourceError } from "./store";
import { navigation } from "./navigation";
import { searchResponse } from "./search";
import { asSource, keyFor, siteUrl } from "./urls";

const sameHost = /(?:https?:)?\/\/infosys\.beckhoff\.com(?=[/?#"')\s<]|$)/gi;
export function localize(text: string, type: string, origin: string) {
  if (!text.toLowerCase().includes("infosys.beckhoff.com")) return text;
  if (/html/i.test(type)) {
    // Preserve visible technical text, listings, whitespace and the legacy doctype.
    return text.replace(
      /<script\b[^>]*>[\s\S]*?<\/script\s*>|<style\b[^>]*>[\s\S]*?<\/style\s*>|<(?:[^>"']|"[^"]*"|'[^']*')+>/gi,
      (tag) => tag.replace(sameHost, origin),
    );
  }
  return text.replace(sameHost, origin);
}

export const textResponse = (body: string, type = "text/html", status = 200) =>
  new Response(body, {
    status,
    headers: {
      "content-type": type.split(";")[0] + "; charset=utf-8",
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
  const range = request.headers.get("range")?.match(/^bytes=(\d*)-(\d*)$/);
  if (range && status === 200 && (range[1] || range[2])) {
    start = range[1] ? Number(range[1]) : Math.max(0, r.size - Number(range[2]));
    end = range[1] && range[2] ? Math.min(Number(range[2]), end) : end;
    if (start > end || start >= r.size)
      return new Response(null, {
        status: 416,
        headers: { "content-range": "bytes */" + r.size },
      });
    status = 206;
    headers.set("content-range", `bytes ${start}-${end}/${r.size}`);
  }
  headers.set("content-length", String(end - start + 1));
  if (request.method === "HEAD" || !r.size) return new Response(null, { status, headers });
  const file = fileOf(r);
  // Chrome can decode a complete JPEG on the GPU and an incrementally
  // received JPEG on the CPU. They round some RGB values differently.
  // Preserve incremental delivery for the larger photographs on loopback.
  const incremental = status === 200 && r.type.startsWith("image/jpeg") && r.size > 32768;
  async function* jpeg() {
    yield* createReadStream(file, { start: 0, end: 8191 });
    await wait(45);
    yield* createReadStream(file, { start: 8192, end });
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
    if (url.pathname.toLowerCase().startsWith("/search/")) {
      const result = await searchResponse(request, url);
      if (result) return result;
    }
    if (request.method !== "GET" && request.method !== "HEAD")
      return new Response(null, {
        status: 405,
        headers: { allow: "GET, HEAD" },
      });
    const key = keyFor(url);
    const stored = lookup(key);
    const nav = !stored && offline ? await navigation(url, true) : undefined;
    if (nav !== undefined) return textResponse(localize(nav, "text/html", url.origin));
    const r = stored || (await getResource(key, offline));
    let response: Response | undefined;
    if (isText(r.type) && ![204, 304].includes(r.status)) {
      const original = await readText(r);
      const rewritten = localize(original, r.type, url.origin);
      if (rewritten !== original) response = textResponse(rewritten, r.type, r.status);
    }
    response ??= storedResponse(r, request);
    if (r.location && r.status >= 300 && r.status < 400) {
      const target = new URL(r.location, asSource(r.key));
      response.headers.set(
        "location",
        siteUrl(target.href) ? target.pathname + target.search + target.hash : target.href,
      );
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

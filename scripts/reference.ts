import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import type { BrowserContext, Page, Request } from "playwright-core";
import { fileOf, lookup, queueWriter, type Resource } from "../src/mirror/db";
import { archive } from "../src/mirror/store";
import { navigationPriority } from "../src/mirror/menu";
import { anonymousSearchReference, feedRequestKey, keyFor, siteUrl } from "../src/mirror/urls";

export const signature = (r: Resource) => [r.status, r.type, r.digest, r.location || ""].join(" ");

function requestPage(request: Request) {
  try {
    return request.frame().page();
  } catch (error) {
    // Chrome sends a popup's first navigation before Playwright has its frame.
    if (!request.isNavigationRequest()) throw error;
  }
}

export function originalResponses(context: BrowserContext, mode: string) {
  const traces = new WeakMap<Page, Map<string, string>>();
  const pending = new Map<Request, [string, string]>();
  const enqueue = queueWriter();
  function trace(page: Page) {
    if (!traces.has(page)) traces.set(page, new Map());
    const sources = traces.get(page)!;
    for (const [request, [key, value]] of pending) {
      if (requestPage(request) !== page) continue;
      sources.set(key, value);
      pending.delete(request);
    }
    return sources;
  }
  function record(request: Request, key: string, value: string) {
    const page = requestPage(request);
    if (page) trace(page).set(key, value);
    else pending.set(request, [key, value]);
  }
  async function setup() {
    if (mode === "live") {
      await context.route("**/*", async (route) => {
        const request = route.request();
        const url = siteUrl(request.url());
        const pathname = url?.pathname.toLowerCase();
        if (!url || !pathname?.startsWith("/search/")) return route.continue();
        if (request.method() !== "GET" || !anonymousSearchReference(url))
          return route.abort("blockedbyclient");
        // Keep the anonymous form and its generated ASP.NET resources from
        // the same visit. Capture the HTTP bytes before Chrome decodes them.
        try {
          const response = await route.fetch({ maxRedirects: 0 });
          try {
            const bytes = await response.body();
            const status = response.status();
            const headers = response.headers();
            if (
              status === 200 ||
              status === 404 ||
              status === 410 ||
              (status >= 300 && status < 400 && headers.location)
            )
              await archive(
                keyFor(url),
                Readable.from([bytes]),
                headers["content-type"] || "application/octet-stream",
                status,
                headers.location || null,
              );
            // APIResponse.body() has already removed HTTP transfer compression.
            delete headers["content-encoding"];
            delete headers["transfer-encoding"];
            headers["content-length"] = String(bytes.length);
            await route.fulfill({ status, headers, body: bytes });
          } finally {
            await response.dispose();
          }
        } catch (error) {
          if (!requestPage(request)?.isClosed()) console.error("Search reference:", String(error));
          await route.abort("failed").catch(() => {});
        }
      });
      context.on("response", (res) => {
        const url = siteUrl(res.url());
        if (
          !url ||
          url.pathname.toLowerCase().startsWith("/search/") ||
          res.request().method() !== "GET"
        )
          return;
        const key = keyFor(url);
        if (lookup(key)) return;
        // DevTools strips text byte-order marks and transcodes legacy text to
        // UTF-8. Let the collector record the original public response.
        const status = res.status();
        if (status === 200 || status === 404 || status === 410)
          enqueue.run(key, navigationPriority(key, 8), key);
        else if (status >= 300 && status < 400 && res.headers().location) enqueue.run(key, 2, key);
      });
      return;
    }
    context.on("page", trace);
    context.on("close", () => pending.clear());
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = siteUrl(request.url());
      if (!url) {
        const external = new URL(request.url());
        if (
          external.hostname !== "statistics.beckhoff.com" &&
          ["document", "image", "font", "stylesheet", "script", "media"].includes(
            request.resourceType(),
          )
        )
          record(request, external.href, "");
        return route.abort("internetdisconnected");
      }
      const key = feedRequestKey(keyFor(url), request.headers()["accept-encoding"] ?? "gzip");
      const resource = lookup(key);
      if (!resource) {
        record(request, key, "");
        if (!url.pathname.toLowerCase().startsWith("/search/"))
          enqueue.run(key, navigationPriority(key, 8), key);
        return route.fulfill({
          status: 503,
          contentType: "text/plain",
          body: "Original response is missing from the archive",
        });
      }
      record(request, key, signature(resource));
      const headers: Record<string, string> = { "content-type": resource.type };
      if (resource.location) headers.location = resource.location;
      if (request.resourceType() === "media" && resource.status === 200) {
        // Chrome seeks within the original MP4 by byte position. Sending the
        // whole file with HTTP 200 on a seek can return the first frame again.
        headers["accept-ranges"] = "bytes";
        const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers().range || "");
        if (range && (range[1] || range[2])) {
          const start = range[1] ? Number(range[1]) : Math.max(0, resource.size - Number(range[2]));
          const end =
            range[1] && range[2] ? Math.min(Number(range[2]), resource.size - 1) : resource.size - 1;
          if (start > end || start >= resource.size)
            return route.fulfill({
              status: 416,
              headers: { "content-range": "bytes */" + resource.size, "content-length": "0" },
            });
          headers["content-range"] = `bytes ${start}-${end}/${resource.size}`;
          headers["content-length"] = String(end - start + 1);
          const bytes = await buffer(createReadStream(fileOf(resource), { start, end }));
          return route.fulfill({ status: 206, headers, body: bytes });
        }
      }
      return route.fulfill({
        status: resource.status,
        contentType: resource.type,
        headers,
        path: fileOf(resource),
      });
    });
  }
  return { setup, trace };
}

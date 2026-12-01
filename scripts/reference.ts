import { Readable } from "node:stream";
import type { BrowserContext, Page } from "playwright-core";
import { fileOf, lookup, queueWriter, type Resource } from "../src/mirror/db";
import { archive } from "../src/mirror/store";
import { keyFor, searchPage, siteUrl } from "../src/mirror/urls";

export const signature = (r: Resource) => [r.status, r.type, r.digest, r.location || ""].join(" ");

export function originalResponses(context: BrowserContext, mode: string) {
  const traces = new WeakMap<Page, Map<string, string>>();
  const writes = new Set<Promise<void>>();
  const enqueue = queueWriter();
  function trace(page: Page) {
    if (!traces.has(page)) traces.set(page, new Map());
    return traces.get(page)!;
  }
  async function setup() {
    if (mode === "live") {
      // Interception disables the HTTP cache, as it does on the offline side.
      await context.route("**/*", (route) => route.continue());
      context.on("response", (res) => {
        const url = siteUrl(res.url());
        if (!url || res.request().method() !== "GET") return;
        const key = keyFor(url);
        // The anonymous form and its ASP.NET resources must come from the same
        // response generation. Only its language selector is sent upstream.
        if (url.pathname.toLowerCase() !== searchPage && lookup(key)) return;
        const task = (async () => {
          const status = res.status(),
            headers = res.headers();
          if (
            status !== 200 &&
            status !== 404 &&
            status !== 410 &&
            !(status >= 300 && status < 400 && headers.location)
          )
            return;
          if (status >= 300 && status < 400) {
            // Chrome follows the hop without exposing its response body.
            // Let the HTTP collector capture both Location and the original bytes.
            enqueue.run(key, 2, key);
            return;
          }
          await archive(
            key,
            Readable.from([await res.body()]),
            headers["content-type"] || "application/octet-stream",
            status,
            headers.location || null,
          );
        })().catch(() => {
          /* An abandoned frame request will be picked up by the crawler. */
        });
        writes.add(task);
        void task.finally(() => writes.delete(task));
      });
      return;
    }
    await context.route("**/*", async (route) => {
      const url = siteUrl(route.request().url());
      if (!url) {
        const request = route.request();
        const external = new URL(request.url());
        if (
          external.hostname !== "statistics.beckhoff.com" &&
          ["document", "image", "font", "stylesheet", "script", "media"].includes(
            request.resourceType(),
          )
        )
          trace(request.frame().page()).set(external.href, "");
        return route.abort("internetdisconnected");
      }
      const key = keyFor(url),
        page = route.request().frame().page();
      const resource = lookup(key);
      if (!resource) {
        trace(page).set(key, "");
        if (!url.pathname.toLowerCase().startsWith("/search/")) enqueue.run(key, 8, key);
        return route.fulfill({
          status: 503,
          contentType: "text/plain",
          body: "Original response is missing from the archive",
        });
      }
      trace(page).set(key, signature(resource));
      const headers: Record<string, string> = { "content-type": resource.type };
      if (resource.location) headers.location = resource.location;
      return route.fulfill({
        status: resource.status,
        contentType: resource.type,
        headers,
        path: fileOf(resource),
      });
    });
  }
  return { setup, trace, flush: () => Promise.allSettled([...writes]) };
}

import { load } from "cheerio";
import { markupReferences } from "./links";
import { asSource, keyFor, siteUrl } from "./urls";

export const newsPages = [
  "/content/1031/rss/bkinfosys_news.htm",
  "/content/1033/rss/bkinfosys_news.htm",
];
export const newsLinkPriority = 18;

export function rssReferences(key: string, type: string, body: string) {
  if (!/xml/i.test(type) || /svg/i.test(type) || !/<rss[\s>]/i.test(body)) return;
  const $ = load(body, { xml: true });
  if (!$.root().children("rss").children("channel").length) return;
  const feed = asSource(key);
  const ownKey = keyFor(feed);
  const targets = new Map<string, number>();
  function remember(url: URL, priority: number) {
    if (url.pathname.toLowerCase().startsWith("/search/")) return;
    const target = keyFor(url);
    if (target !== ownKey && priority < (targets.get(target) ?? Infinity))
      targets.set(target, priority);
  }
  for (const field of $(
    "channel > link, channel > image > url, item > link, item > enclosure, item > description, item > content\\:encoded",
  ).toArray()) {
    let base = feed;
    for (const el of [...$(field).parents().toArray().reverse(), field]) {
      const value = $(el).attr("xml:base");
      if (value && URL.canParse(value, base)) base = new URL(value, base);
    }
    const node = $(field);
    if (field.tagName === "description" || field.tagName === "content:encoded") {
      // XML parsing decodes escaped markup and unwraps CDATA. An RSS
      // reader then parses that result as HTML and requests its resources.
      const fragment = node.children().length ? node.html() : node.text();
      if (fragment) markupReferences(load(fragment, {}, false), base, remember, newsLinkPriority);
    } else {
      const value = field.tagName === "enclosure" ? node.attr("url") : node.text().trim();
      const url = value && siteUrl(value, base);
      if (url) remember(url, field.tagName === "link" ? newsLinkPriority : 6);
    }
  }
  return targets;
}

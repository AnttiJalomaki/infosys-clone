import type { CheerioAPI } from "cheerio";
import { attachment, siteUrl } from "./urls";

type Visit = (url: URL, priority: number) => void;

function reference(value: string | undefined, base: URL, priority: number, visit: Visit) {
  if (!value || value.startsWith("#")) return;
  const url = siteUrl(value, base);
  if (url) visit(url, priority);
}

export function cssReferences(css: string, base: URL, visit: Visit) {
  const uncommented = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const match of uncommented.matchAll(
    /url\(\s*["']?([^)'"]+)["']?\s*\)|@import\s+["']([^"']+)["']/gi,
  )) {
    reference((match[1] || match[2]).trim(), base, 1, visit);
  }
}

// An RSS description contains an HTML fragment with the same resource
// attributes as an article. Resolve both with the browser's document base.
export function markupReferences($: CheerioAPI, base: URL, visit: Visit, pagePriority = 30) {
  const href = $("base[href]").first().attr("href");
  const documentUrl = href && URL.canParse(href, base) ? new URL(href, base) : base;
  for (const el of $(
    "[src],[href],[background],[poster],[data-src],[srcset],object[data],image",
  ).toArray()) {
    const tag = el.tagName.toLowerCase();
    if (tag === "base") continue;
    const node = $(el);
    for (const attr of [
      "src",
      "href",
      "xlink:href",
      "data-src",
      "background",
      "poster",
      ...(tag === "object" ? ["data"] : []),
    ]) {
      const value = node.attr(attr);
      if (!value || value.startsWith("#")) continue;
      const url = siteUrl(value, documentUrl);
      if (!url) continue;
      const linked = tag === "a" || tag === "area";
      visit(url, linked ? (attachment(url) ? 6 : pagePriority) : 1);
    }
    for (const part of (node.attr("srcset") || "").split(","))
      reference(part.trim().split(/\s+/)[0], documentUrl, 1, visit);
  }
  $("style,[style]").each((_, el) => {
    cssReferences($(el).attr("style") || $(el).text(), documentUrl, visit);
  });
  return documentUrl;
}

import { SaxesParser } from "saxes";
import { asSource, keyFor, siteUrl, source } from "./urls";

type Entry = { key: string; lastmod: string | null };

export function sitemapPagePriority(key: string) {
  return /^\/content\/103[13]\/[^/?#]+\/index\.html?$/.test(key) ? 26 : 50;
}

export function parseSitemap(key: string, xml: string) {
  const entries: Entry[] = [];
  const base = asSource(key);
  const parser = new SaxesParser({ xmlns: true });
  let depth = 0,
    root = "",
    namespace = "",
    lastmod = "";
  let loc: string | undefined;
  let inEntry = false,
    field = "";
  parser.on("opentag", (tag) => {
    depth++;
    if (depth === 1) {
      root = tag.local;
      namespace = tag.uri;
      if (root !== "sitemapindex" && root !== "urlset")
        throw new Error("Unexpected sitemap root in " + key);
    } else if (depth === 2 && tag.uri === namespace) {
      if (tag.local !== (root === "sitemapindex" ? "sitemap" : "url"))
        throw new Error("Unexpected sitemap entry in " + key);
      inEntry = true;
      loc = undefined;
      lastmod = "";
    } else if (depth === 3 && inEntry && tag.uri === namespace) {
      field = tag.local;
      if (field === "loc") {
        if (loc !== undefined) throw new Error("Duplicate location in sitemap " + key);
        loc = "";
      }
    }
  });
  function characters(value: string) {
    if ((depth === 1 || (depth === 2 && inEntry)) && value.trim())
      throw new Error("Unexpected text in sitemap " + key);
    if (depth !== 3) return;
    if (field === "loc") loc += value;
    if (field === "lastmod") lastmod += value;
  }
  parser.on("text", characters);
  parser.on("cdata", characters);
  parser.on("closetag", () => {
    if (depth === 3) field = "";
    if (depth === 2 && inEntry) {
      const location = loc?.trim();
      const url = location && siteUrl(location, base);
      if (!url || url.origin !== source)
        throw new Error("Invalid sitemap location in " + key + ": " + loc);
      entries.push({ key: keyFor(url), lastmod: lastmod.trim() || null });
      inEntry = false;
    }
    depth--;
  });
  parser.write(xml).close();
  return { index: root === "sitemapindex", entries };
}

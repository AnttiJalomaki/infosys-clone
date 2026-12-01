import { load } from "cheerio";
import { db, queueWriter } from "./db";
import { asSource, keyFor, menuPath, siteUrl } from "./urls";

// Smaller priorities hydrate the dependencies needed to display the active section first.
export function discover(key: string, type: string, body: string) {
  const base = asSource(key);
  const enqueue = queueWriter();
  function add(value: string | undefined, priority: number) {
    if (!value || value.startsWith("#")) return;
    const url = siteUrl(value, base);
    if (!url || url.pathname.toLowerCase().startsWith("/search/")) return;
    if (menuPath.test(url.pathname) && url.searchParams.has("id")) {
      const id = url.searchParams.get("id");
      if (id && /^\d+$/.test(id)) url.search = "?id=" + id;
    }
    const target = keyFor(url);
    if (target !== key) enqueue.run(target, priority, target);
  }
  function cssReferences(css: string) {
    const uncommented = css.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const match of uncommented.matchAll(
      /url\(\s*["']?([^)'"]+)["']?\s*\)|@import\s+["']([^"']+)["']/gi,
    )) {
      add((match[1] || match[2]).trim(), 1);
    }
  }

  if (/^\/(?:content\/\d+\/)?sitemap\d*\.xml$/i.test(base.pathname)) {
    const page = db().prepare(
      "INSERT INTO sitemap(key,lastmod) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET lastmod=excluded.lastmod",
    );
    for (const m of body.matchAll(
      /<(sitemap|url)>\s*<loc>([^<]+)<\/loc>(?:\s*<lastmod>([^<]+)<\/lastmod>)?/gi,
    )) {
      const child = siteUrl(m[2].replaceAll("&amp;", "&"), base);
      if (!child) continue;
      const target = keyFor(child);
      if (m[1] === "url") page.run(target, m[3] || null);
      add(child.href, m[1] === "url" ? 50 : 0);
    }
    return;
  }
  if (/css/i.test(type)) return cssReferences(body);
  if (!/html|xml|svg/i.test(type)) return;
  const $ = load(body, { xml: /xml|svg/i.test(type) && !/html/i.test(type) });
  const documentUrl = siteUrl($("base[href]").first().attr("href") || base.href, base) || base;
  for (const el of $(
    "[src],[href],[background],[poster],[data-src],[srcset],object[data],image",
  ).toArray()) {
    const tag = el.tagName.toLowerCase();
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
      if (url) add(url.href, tag === "a" || tag === "area" ? 30 : 1);
    }
    for (const part of (node.attr("srcset") || "").split(",")) add(part.trim().split(/\s+/)[0], 1);
  }
  $("style,[style]").each((_, el) => cssReferences($(el).attr("style") || $(el).text()));
  $("meta[http-equiv]").each((_, el) => {
    if ($(el).attr("http-equiv")?.toLowerCase() === "refresh")
      add(
        $(el)
          .attr("content")
          ?.match(/url\s*=\s*(.+)$/i)?.[1]
          ?.trim(),
        2,
      );
  });
  // RSS items and enclosures are text/attribute URLs, not ordinary HTML links.
  if (/xml/.test(type)) {
    $("item > link, entry > id").each((_, el) => add($(el).text().trim(), 30));
    $("enclosure[url]").each((_, el) => add($(el).attr("url"), 20));
  }
  if (base.pathname.startsWith("/content/") && /html/i.test(type)) {
    const title = $("title").first().text().trim();
    const language = base.pathname.startsWith("/content/1031/") ? "german" : "english";
    add("/" + language + "/menu/menu.php?content=../.." + base.pathname + "&id=&ancRel=1", 35);
    if (!title) return;
    $("script,style,noscript").remove();
    $("p, li, h1, h2, h3, h4, div, td, th, br").after(" ");
    const contents = $("body").text().replace(/\s+/g, " ").trim();
    const sql = db();
    const old = sql.prepare("SELECT article_rowid FROM indexed_articles WHERE key=?").get(key);
    if (old) sql.prepare("DELETE FROM articles WHERE rowid=?").run(old.article_rowid);
    const row = sql
      .prepare("INSERT INTO articles(key,title,body) VALUES(?,?,?)")
      .run(key, title, contents);
    sql
      .prepare("INSERT OR REPLACE INTO indexed_articles VALUES(?,?)")
      .run(key, row.lastInsertRowid);
  }
}

import { indexHtml } from "./search-index";
import { load } from "cheerio";
import { db, queueRevision, queueWriter } from "./db";
import { parseSitemap } from "./sitemap";
import { articleMenuKey, menuLinks, recordMenuLinks } from "./menu";
import { asSource, attachment, keyFor, menuPath, siteUrl, source } from "./urls";

// The original language selector replaces the LCID and checks that the
// translated article exists. The published sitemap supplies that check offline.
export function queuePublishedTranslation(key: string) {
  const article = /^\/content\/(1031|1033)(\/[^?]+\.html?)$/i.exec(key);
  if (!article) return;
  const translated = "/content/" + (article[1] === "1031" ? "1033" : "1031") + article[2];
  if (db().prepare("SELECT 1 FROM sitemap WHERE key=?").get(translated))
    queueWriter().run(translated, 20, translated);
}

// Smaller priorities hydrate the dependencies needed to display the active section first.
export function discover(
  key: string,
  type: string,
  body: string,
  status = 200,
  { version, linksOnly = false }: { version?: string; linksOnly?: boolean } = {},
) {
  const base = asSource(key);
  const enqueue = queueWriter();
  function queue(target: string, priority: number) {
    if (target === key) return;
    if (version && priority <= 6) queueRevision(target, version, priority);
    else enqueue.run(target, priority, target);
  }
  function add(value: string | undefined, priority: number) {
    if (!value || value.startsWith("#")) return;
    const url = siteUrl(value, base);
    if (!url || url.pathname.toLowerCase().startsWith("/search/")) return;
    if (menuPath.test(url.pathname) && url.searchParams.has("id")) {
      const id = url.searchParams.get("id");
      if (id && /^\d+$/.test(id)) url.search = "?id=" + id;
    }
    const target = keyFor(url);
    queue(target, priority);
    if (url.origin === source && attachment(url)) {
      // Some articles link to Resources/ where the sitemap lists resources/.
      // Fetch both spellings: only the publisher can establish their content.
      const spellings = db()
        .prepare(
          "SELECT key FROM sitemap WHERE key=? COLLATE NOCASE AND key<>? " +
            "AND key NOT GLOB '*.htm' AND key NOT GLOB '*.html'",
        )
        .all(target, target);
      for (const row of spellings) queue(String(row.key), priority);
    }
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
    if (db().prepare("SELECT 1 FROM settings WHERE key='sitemaps-version'").get()) return;
    const page = db().prepare(
      "INSERT INTO sitemap(key,lastmod) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET lastmod=excluded.lastmod",
    );
    const sitemap = parseSitemap(key, body);
    for (const entry of sitemap.entries) {
      if (!sitemap.index) page.run(entry.key, entry.lastmod);
      add(entry.key, sitemap.index ? 0 : 50);
    }
    return;
  }
  if (/css/i.test(type)) return cssReferences(body);
  if (!/html|xml|svg/i.test(type)) return;
  const $ = load(body, { xml: /xml|svg/i.test(type) && !/html/i.test(type) });
  if (status === 200 && menuPath.test(base.pathname)) recordMenuLinks(menuLinks(base.pathname, $));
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
      if (url) {
        const linked = tag === "a" || tag === "area";
        add(url.href, linked ? (attachment(url) ? 6 : 30) : 1);
      }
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
    const language = base.pathname.startsWith("/content/1031/") ? "german" : "english";
    // The published styles.js opens these two addresses on direct article visits.
    const opensFrames =
      /^\/content\/(?:1031|1033)\//.test(base.pathname) &&
      $("script[src]")
        .toArray()
        .some((el) => siteUrl($(el).attr("src")!, documentUrl)?.pathname === "/includes/styles.js");
    if (opensFrames) {
      const wrapper = language === "german" ? "/index.php" : "/english.php";
      add(wrapper + "?" + new URLSearchParams({ content: ".." + base.pathname, id: "" }), 5);
    }
    add(articleMenuKey("/" + language + "/menu/menu.php", base.pathname), opensFrames ? 6 : 35);
    if (status === 200 && !linksOnly) {
      indexHtml(key, $);
      queuePublishedTranslation(key);
    }
  }
}

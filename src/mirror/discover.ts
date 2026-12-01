import { indexHtml } from "./search-index";
import { load } from "cheerio";
import { db, queueRevision, queueWriter } from "./db";
import { newsLinkPriority, newsPages, rssReferences } from "./feeds";
import { cssReferences, markupReferences } from "./links";
import { parseSitemap, sitemapPagePriority } from "./sitemap";
import { articleMenuKey, menuLinks, navigationPriority, recordMenuLinks } from "./menu";
import { articlePath, recordPageFiles } from "./page-files";
import { asSource, attachment, feedEncoding, keyFor, menuPath, siteUrl, source } from "./urls";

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
    else enqueue.run(target, navigationPriority(target, priority), target);
  }
  function add(value: string | undefined, priority: number) {
    if (!value || value.startsWith("#")) return;
    const url = siteUrl(value, base);
    if (url) visit(url, priority);
  }
  function visit(url: URL, priority: number) {
    if (url.pathname.toLowerCase().startsWith("/search/")) return;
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
    return target;
  }

  if (/^\/(?:content\/\d+\/)?sitemap\d*\.xml$/i.test(base.pathname)) {
    if (db().prepare("SELECT 1 FROM settings WHERE key='sitemaps-version'").get()) return;
    const page = db().prepare(
      "INSERT INTO sitemap(key,lastmod) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET lastmod=excluded.lastmod",
    );
    const sitemap = parseSitemap(key, body);
    for (const entry of sitemap.entries) {
      if (!sitemap.index) page.run(entry.key, entry.lastmod);
      add(entry.key, sitemap.index ? 0 : sitemapPagePriority(entry.key));
    }
    return;
  }
  if (/css/i.test(type)) return cssReferences(body, base, visit);
  if (!/html|xml|svg/i.test(type)) return;
  const $ = load(body, { xml: /xml|svg/i.test(type) && !/html/i.test(type) });
  if (status === 200 && menuPath.test(base.pathname)) recordMenuLinks(menuLinks(base.pathname, $));
  const needed =
    status === 200 && articlePath.test(key) && /html/i.test(type) ? new Set<string>() : undefined;
  const documentUrl = markupReferences(
    $,
    base,
    (url, priority) => {
      const target = visit(url, priority);
      if (target && priority <= 6) needed?.add(target);
    },
    newsPages.includes(key) ? newsLinkPriority : 30,
  );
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
  const feed = rssReferences(key, type, body);
  if (feed) {
    const encoding = feedEncoding(key);
    if (encoding === "gzip") queue(key + "#identity", 6);
    if (encoding === "identity") queue(keyFor(base), 6);
    for (const [target, priority] of feed) add(target, priority);
  } else if (/xml/.test(type)) {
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
    const menuPathname = "/" + language + "/menu/menu.php";
    const selected = articleMenuKey(menuPathname, base.pathname);
    if (opensFrames) {
      const wrapper = language === "german" ? "/index.php" : "/english.php";
      add(wrapper + "?" + new URLSearchParams({ content: ".." + base.pathname, id: "" }), 5);
      needed?.add(wrapper);
      needed?.add(menuPathname);
      needed?.add(selected);
    }
    add(selected, opensFrames ? 6 : 35);
    if (needed) recordPageFiles(key, needed);
    if (status === 200 && !linksOnly) {
      indexHtml(key, $);
      queuePublishedTranslation(key);
    }
  }
}

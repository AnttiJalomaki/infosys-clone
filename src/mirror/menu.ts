import { createHash } from "node:crypto";
import { load, type CheerioAPI } from "cheerio";
import { db, lookup, queueRevision, queueWriter, transaction, type Resource } from "./db";
import { asSource, menuPath, siteUrl, source } from "./urls";

// A direct article visit opens the publisher's selected menu by document path.
// Clicking a folder requests the same selected node by its tree ID instead.
const articleMenu = /^\/(english|german)\/menu\/menu\.php\?ancRel=1&content=/;
const scrollScript =
  /<script type="text\/javascript">anchorRefresh\('a([1-9]\d*)'\);<\/script>(?=<\/body>)/;
export const highlight = 'style="color:#ef0000;font-weight:bold;"';

// The first left frame shows the captured root menu. styles.js then opens
// the selected tree. Keep that second response and all unique assets urgent.
// Sample both transient addresses of the same article together so independent
// Chrome comparisons keep completing while the rest wait behind new content.
export function navigationPriority(key: string, priority: number) {
  const match =
    /^(\/(?:english\.php|index\.php|(?:english|german)\/menu\/menu\.php))\?content=\.\.%2F(content%2F(103[13])%2F[\w.%+-]+\.html?)&id=$/.exec(
      key,
    );
  if (!match) return priority;
  const [, template, encoded, language] = match;
  if (template.includes("english") !== (language === "1033")) return priority;
  const article = new URLSearchParams("p=%2F" + encoded).get("p")!;
  if (createHash("sha256").update(article).digest()[0] < 32) return priority;
  if (lookup(template)?.status !== 200 || lookup(article)?.status !== 200) return priority;
  return Math.max(priority, 60);
}

export function articleMenuKey(pathname: string, article: string) {
  return pathname + "?" + new URLSearchParams({ ancRel: "1", content: "../.." + article, id: "" });
}

function linkedArticle(pathname: string, href: string, elementId: string) {
  const id = /^e([1-9]\d*)$/.exec(elementId)?.[1];
  if (!id) return;
  const target = siteUrl(href, source + pathname);
  const prefix = pathname.startsWith("/german/") ? "/content/1031/" : "/content/1033/";
  if (
    target?.origin === source &&
    target.pathname.startsWith(prefix) &&
    /\.html?$/i.test(target.pathname) &&
    target.searchParams.get("id") === id
  )
    return { article: target.pathname, id };
}

export function selectedArticle(markup: string, pathname: string, id: string) {
  const $ = load(markup);
  const link = $('a[target="main"][id="e' + id + '"][href]').first();
  if (link.attr("style") !== "color:#ef0000;font-weight:bold;") return;
  return linkedArticle(pathname, link.attr("href")!, link.attr("id")!)?.article;
}

export function menuLinks(pathname: string, $: CheerioAPI) {
  return $('a[target="main"][href][id]')
    .toArray()
    .flatMap((element) => {
      const ref = linkedArticle(pathname, element.attribs.href, element.attribs.id);
      return ref
        ? [{ menu: articleMenuKey(pathname, ref.article), node: pathname + "?id=" + ref.id }]
        : [];
    });
}

// Keep the publisher's link even when its article has not yet been captured.
// Only an actual selected menu can supply the tree at the alternate location.
export function recordMenuLinks(links: ReturnType<typeof menuLinks>) {
  if (!links.length) return;
  const sql = db();
  const remember = sql.prepare("INSERT OR IGNORE INTO menu_occurrences VALUES(?,?)");
  const selected = sql.prepare("SELECT node_key FROM menu_sources WHERE source_key=?");
  const enqueue = queueWriter();
  for (const { menu, node } of links) {
    if (!remember.run(menu, node).changes) continue;
    const primary = selected.get(menu)?.node_key;
    if (primary && primary !== node) enqueue.run(node, 6, node);
  }
}

export function indexMenu(key: string, markup?: string, version?: string) {
  if (!articleMenu.test(key)) return;
  const [pathname, query] = key.split("?", 2);
  const params = new URLSearchParams(query);
  const match = markup?.match(scrollScript);
  if (
    markup &&
    match &&
    !params.get("id") &&
    !params.has("noHl") &&
    params.get("content")?.startsWith("../../content/") &&
    markup.includes('name="a' + match[1] + '"') &&
    markup.includes(highlight + ' id="e' + match[1] + '"')
  ) {
    const sql = db();
    const node = pathname + "?id=" + match[1];
    sql.prepare("INSERT OR REPLACE INTO menu_sources VALUES(?,?)").run(key, node);
    const others = sql.prepare(
      "SELECT node_key FROM menu_occurrences WHERE article_menu=? AND node_key<>?",
    );
    const enqueue = queueWriter();
    for (const row of others.all(key, node)) {
      const alternate = String(row.node_key);
      if (version) queueRevision(alternate, version, 6);
      else enqueue.run(alternate, 6, alternate);
    }
  } else {
    db().prepare("DELETE FROM menu_sources WHERE source_key=?").run(key);
  }
}

export function menuSource(node: string) {
  return db()
    .prepare(
      `SELECT r.* FROM menu_sources m JOIN resources r ON r.key=m.source_key
    WHERE m.node_key=? AND r.status=200 AND r.type LIKE '%html%'
    ORDER BY r.captured DESC,r.key LIMIT 1`,
    )
    .get(node) as unknown as Resource | undefined;
}

export function withoutMenuScroll(markup: string) {
  return markup.replace(scrollScript, "");
}

// Archives made before the node index still contain the original menu bytes.
// Page through just those captures. A browser and the background collector can
// run this concurrently, or resume after an interruption.
export async function indexCapturedMenus(read: (r: Resource) => Promise<string>) {
  const sql = db();
  const marker = "menu-sources-v2";
  const checkpoint = sql.prepare("SELECT value FROM settings WHERE key=?");
  const advance = sql.prepare("INSERT OR REPLACE INTO settings VALUES(?,?)");
  const cursor = () => String(checkpoint.get(marker)?.value || "");
  const batch =
    sql.prepare(`SELECT * FROM resources WHERE key>? AND status=200 AND type LIKE '%html%' AND (
    key GLOB '/english/menu/menu.php*' OR key GLOB '/german/menu/menu.php*') ORDER BY key LIMIT 64`);
  for (;;) {
    const start = cursor();
    if (start === "complete") return;
    const rows = batch.all(start) as unknown as Resource[];
    const menus = await Promise.all(
      rows.map(async (r) => {
        const markup = await read(r);
        const pathname = asSource(r.key).pathname;
        return { markup, links: menuPath.test(pathname) ? menuLinks(pathname, load(markup)) : [] };
      }),
    );
    transaction(() => {
      if (cursor() !== start) return;
      for (const [i, r] of rows.entries()) {
        const current = lookup(r.key);
        if (current?.digest !== r.digest || current.status !== 200 || current.type !== r.type)
          continue;
        indexMenu(r.key, menus[i].markup);
        recordMenuLinks(menus[i].links);
      }
      advance.run(marker, rows.length === 64 ? rows[63].key : "complete");
    });
  }
}

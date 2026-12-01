import { db, lookup, transaction, type Resource } from "./db";

// A direct article visit opens the publisher's selected menu by document path.
// Clicking a folder requests the same selected node by its tree ID instead.
const articleMenu = /^\/(english|german)\/menu\/menu\.php\?ancRel=1&content=/;
const scrollScript =
  /<script type="text\/javascript">anchorRefresh\('a([1-9]\d*)'\);<\/script>(?=<\/body>)/;
export const highlight = 'style="color:#ef0000;font-weight:bold;"';

export function indexMenu(key: string, markup?: string) {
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
    db()
      .prepare("INSERT OR REPLACE INTO menu_sources VALUES(?,?)")
      .run(key, pathname + "?id=" + match[1]);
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
  const marker = "menu-sources-v1";
  const checkpoint = sql.prepare("SELECT value FROM settings WHERE key=?");
  const advance = sql.prepare("INSERT OR REPLACE INTO settings VALUES(?,?)");
  const cursor = () => String(checkpoint.get(marker)?.value || "");
  const batch =
    sql.prepare(`SELECT * FROM resources WHERE key>? AND status=200 AND type LIKE '%html%' AND (
    key GLOB '/english/menu/menu.php[?]ancRel=1&content=*' OR
    key GLOB '/german/menu/menu.php[?]ancRel=1&content=*') ORDER BY key LIMIT 64`);
  for (;;) {
    const start = cursor();
    if (start === "complete") return;
    const rows = batch.all(start) as unknown as Resource[];
    const markup = await Promise.all(rows.map((r) => read(r)));
    transaction(() => {
      if (cursor() !== start) return;
      for (const [i, r] of rows.entries()) {
        const current = lookup(r.key);
        if (current?.digest === r.digest && current.status === 200 && current.type === r.type)
          indexMenu(r.key, markup[i]);
      }
      advance.run(marker, rows.length === 64 ? rows[63].key : "complete");
    });
  }
}

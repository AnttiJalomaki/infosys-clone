import { Readable } from "node:stream";
import {
  db,
  finishCapture,
  queueRevision,
  queueWriter,
  recordResource,
  transaction,
  type Resource,
} from "../src/mirror/db";
import { parseSitemap, sitemapPagePriority } from "../src/mirror/sitemap";
import { queuePublishedNews } from "./feeds";
import { decode, storeBlob } from "../src/mirror/store";

type Capture = Omit<Resource, "captured">;

// Make the published manuals accessible before draining a single manual's article links.
// Also promote covers that older collectors already placed in the queue.
export function queueManualStartPages() {
  const enqueue = queueWriter();
  const candidates = db().prepare("SELECT key FROM sitemap WHERE key GLOB '/content/*/index.htm*'");
  for (const row of candidates.all()) {
    const key = String(row.key);
    const priority = sitemapPagePriority(key);
    if (priority < 50) enqueue.run(key, priority, key);
  }
}

export async function refreshSitemaps(read: (key: string) => Promise<Response>) {
  const sql = db();
  const generation = () =>
    sql.prepare("SELECT value FROM settings WHERE key='sitemaps-version'").get()?.value;
  const startedFrom = generation();
  const maps = new Map<string, Capture>();
  const pages = new Map<string, string | null>();
  // Set iteration includes children added by an index, visits each map once
  // and handles nested indexes shared between languages.
  const children = new Set(["/sitemap.xml"]);
  let hasUrlSet = false;
  for (const key of children) {
    const response = await read(key);
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error("Sitemap returned HTTP " + response.status + " for " + key);
    }
    const type = response.headers.get("content-type") || "application/xml";
    const bytes = Buffer.from(await response.arrayBuffer());
    const map = parseSitemap(key, decode(bytes, type));
    if (!map.index) hasUrlSet = true;
    const blob = await storeBlob(Readable.from([bytes]));
    maps.set(key, { key, type, status: 200, location: null, ...blob });
    for (const entry of map.entries) {
      if (map.index) children.add(entry.key);
      else if (
        !pages.has(entry.key) ||
        (entry.lastmod && entry.lastmod > (pages.get(entry.key) || ""))
      )
        pages.set(entry.key, entry.lastmod);
    }
  }
  if (!hasUrlSet) throw new Error("The sitemap indexes do not lead to a URL set");
  return transaction(() => {
    if (generation() !== startedFrom) return { superseded: true, maps: maps.size };
    const version = String(Number(startedFrom ?? 0) + 1).padStart(16, "0");
    sql.exec("CREATE TEMP TABLE next_sitemap(key TEXT PRIMARY KEY, lastmod TEXT) WITHOUT ROWID");
    const insert = sql.prepare("INSERT INTO next_sitemap VALUES(?,?)");
    for (const [key, lastmod] of pages) insert.run(key, lastmod);
    sql.exec(`
      CREATE TEMP TABLE sitemap_changes AS
        SELECT n.key,CASE WHEN s.key IS NULL THEN 'added' ELSE 'changed' END AS action
        FROM next_sitemap n LEFT JOIN sitemap s ON s.key=n.key
        WHERE s.key IS NULL OR s.lastmod IS NOT n.lastmod
        UNION ALL SELECT s.key,'unlisted' FROM sitemap s
        WHERE NOT EXISTS (SELECT 1 FROM next_sitemap n WHERE n.key=s.key);
    `);
    const counts = { added: 0, changed: 0, unlisted: 0 };
    for (const row of sql
      .prepare("SELECT action,count(*) n FROM sitemap_changes GROUP BY action")
      .all())
      counts[row.action as keyof typeof counts] = Number(row.n);

    // Keep serving the last captured response until a fresh GET succeeds.
    // Unlisted URLs may still work through links on other pages.
    const capturedChanges = sql
      .prepare(
        `SELECT c.key FROM sitemap_changes c
      WHERE EXISTS (SELECT 1 FROM resources r WHERE r.key=c.key)
         OR EXISTS (SELECT 1 FROM queue q WHERE q.key=c.key AND q.available>?)`,
      )
      .all(Date.now());
    for (const row of capturedChanges) queueRevision(String(row.key), version, 12);
    sql.exec(`
      DELETE FROM sitemap WHERE key IN (SELECT key FROM sitemap_changes WHERE action='unlisted');
      INSERT OR REPLACE INTO sitemap(key,lastmod) SELECT n.key,n.lastmod FROM next_sitemap n
        JOIN sitemap_changes c ON n.key=c.key WHERE c.action IN ('added','changed');
      INSERT OR IGNORE INTO queue(key,priority) SELECT n.key,50 FROM next_sitemap n
        WHERE NOT EXISTS (SELECT 1 FROM resources r WHERE r.key=n.key);
    `);
    if (startedFrom !== undefined) {
      sql.exec(`INSERT INTO queue(key,priority) SELECT c.key,24 FROM sitemap_changes c
        WHERE c.action IN ('added','unlisted')
          AND NOT EXISTS (SELECT 1 FROM resources r WHERE r.key=c.key)
        ON CONFLICT(key) DO UPDATE SET priority=excluded.priority
          WHERE queue.priority>excluded.priority`);
    }
    queueManualStartPages();
    sql.exec("DROP TABLE sitemap_changes; DROP TABLE next_sitemap");
    queuePublishedNews(version);
    for (const map of maps.values()) {
      recordResource(map);
      finishCapture(map.key);
    }
    const setting = sql.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)");
    setting.run("sitemaps-checked", String(Date.now()));
    setting.run("sitemaps-version", version);
    return { maps: maps.size, urls: pages.size, ...counts };
  });
}

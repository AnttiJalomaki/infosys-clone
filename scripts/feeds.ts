import { db, lookup, queueRevision, transaction, type Resource } from "../src/mirror/db";
import { discover } from "../src/mirror/discover";
import { newsPages } from "../src/mirror/feeds";
import { readText } from "../src/mirror/store";

// Each news page advertises an RSS feed with its own publication dates.
// Those feeds do not have individual lastmod entries in the sitemap.
export function queuePublishedNews(version: string) {
  const sql = db();
  const last = sql.prepare("SELECT value FROM settings WHERE key='news-checked'").get()?.value;
  const now = Date.now();
  if (now - Number(last || 0) < 86_400_000) return;
  const listed = sql.prepare("SELECT 1 FROM sitemap WHERE key=?");
  const pages = newsPages.filter((key) => listed.get(key));
  if (!pages.length) return;
  for (const key of pages) queueRevision(key, version, 10);
  // The closing sitemap check can run as soon as these captures finish.
  sql.prepare("INSERT OR REPLACE INTO settings VALUES('news-checked',?)").run(String(now));
}

export async function revisitPublishedNews() {
  const rows = db().prepare(`SELECT * FROM resources WHERE key GLOB '/content/103[13]/rss/*'
    AND status=200 AND (type LIKE '%html%' OR type LIKE '%xml%')`).all() as unknown as Resource[];
  for (const r of rows) {
    const body = await readText(r);
    transaction(() => {
      const current = lookup(r.key);
      if (current?.digest === r.digest && current.status === r.status && current.type === r.type)
        discover(r.key, r.type, body, r.status, { linksOnly: true });
    });
  }
}

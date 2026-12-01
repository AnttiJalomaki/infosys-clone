import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const dataDir = path.resolve(
  /* turbopackIgnore: true */ process.env.INFOSYS_DATA_DIR || "data",
);
let connection: DatabaseSync | undefined;

export function db() {
  if (connection) return connection;
  mkdirSync(dataDir, { recursive: true });
  const sql = new DatabaseSync(path.join(dataDir, "mirror.sqlite"));
  sql.exec(`
    PRAGMA busy_timeout = 15000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS resources (
      key TEXT PRIMARY KEY, status INTEGER NOT NULL, type TEXT NOT NULL, digest TEXT NOT NULL,
      size INTEGER NOT NULL, location TEXT, captured TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS sitemap (key TEXT PRIMARY KEY, lastmod TEXT);
    CREATE TABLE IF NOT EXISTS queue (
      key TEXT PRIMARY KEY, priority INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      available INTEGER NOT NULL DEFAULT 0, error TEXT
    );
    CREATE INDEX IF NOT EXISTS queue_priority ON queue(priority, available);
    CREATE VIRTUAL TABLE IF NOT EXISTS articles USING fts5(key UNINDEXED, title, body, tokenize='unicode61 remove_diacritics 2');
    CREATE TABLE IF NOT EXISTS indexed_articles (key TEXT PRIMARY KEY, article_rowid INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  connection = sql;
  return sql;
}

export function transaction<T>(work: () => T): T {
  const sql = db();
  sql.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    sql.exec("COMMIT");
    return result;
  } catch (e) {
    sql.exec("ROLLBACK");
    throw e;
  }
}

export interface Resource {
  key: string;
  status: number;
  type: string;
  digest: string;
  size: number;
  location: string | null;
  captured: string;
}

export function lookup(key: string) {
  return db().prepare("SELECT * FROM resources WHERE key=?").get(key) as unknown as
    Resource | undefined;
}

export function fileOf(resource: Pick<Resource, "digest">) {
  return path.join(dataDir, "blobs", resource.digest.slice(0, 2), resource.digest);
}

export function queueWriter() {
  return db().prepare(`INSERT INTO queue (key,priority)
    SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM resources WHERE key=?)
    ON CONFLICT(key) DO UPDATE SET priority=excluded.priority WHERE excluded.priority<queue.priority`);
}

export function statistics() {
  const one = (query: string) => Number(db().prepare(query).get()?.n ?? 0);
  const counts = db()
    .prepare(
      `SELECT count(*) AS urls,
    count(*) FILTER (WHERE html) AS pages, count(*) FILTER (WHERE NOT html) AS downloads,
    count(*) FILTER (WHERE html AND status=200) AS storedPages,
    count(*) FILTER (WHERE NOT html AND status=200) AS storedDownloads,
    count(*) FILTER (WHERE status BETWEEN 300 AND 399) AS redirects,
    count(*) FILTER (WHERE status IN (404,410)) AS unavailable
    FROM (SELECT (s.key LIKE '%.html' OR s.key LIKE '%.htm') AS html,r.status
          FROM sitemap s LEFT JOIN resources r ON r.key=s.key)`,
    )
    .get()!;
  return {
    sitemapUrls: Number(counts.urls),
    sitemapPages: Number(counts.pages),
    sitemapDownloads: Number(counts.downloads),
    storedPages: Number(counts.storedPages),
    storedDownloads: Number(counts.storedDownloads),
    sourceRedirects: Number(counts.redirects),
    unavailableSitemapUrls: Number(counts.unavailable),
    archivedResources: one("SELECT count(*) n FROM resources WHERE status BETWEEN 200 AND 399"),
    sourceErrors: one("SELECT count(*) n FROM resources WHERE status>=400"),
    indexedArticles: one("SELECT count(*) n FROM indexed_articles"),
    queued: one("SELECT count(*) n FROM queue"),
    retrying: one("SELECT count(*) n FROM queue WHERE error IS NOT NULL"),
  };
}

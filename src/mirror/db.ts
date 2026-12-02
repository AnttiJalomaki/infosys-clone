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
    CREATE INDEX IF NOT EXISTS sitemap_file_spelling ON sitemap(key COLLATE NOCASE)
      WHERE key NOT GLOB '*.htm' AND key NOT GLOB '*.html';
    CREATE TABLE IF NOT EXISTS revalidations (key TEXT PRIMARY KEY, version TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS resource_revisions (key TEXT PRIMARY KEY, version TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS page_files (
      page TEXT PRIMARY KEY, digest TEXT NOT NULL, missing INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS page_files_one ON page_files(page) WHERE missing=1;
    CREATE TABLE IF NOT EXISTS missing_files (
      page TEXT NOT NULL, file TEXT NOT NULL, PRIMARY KEY(page,file)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS missing_files_by_file ON missing_files(file);
    CREATE TABLE IF NOT EXISTS captured_file_uses (
      page TEXT NOT NULL, file TEXT NOT NULL, PRIMARY KEY(page,file)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS captured_uses_by_file ON captured_file_uses(file);
    CREATE TABLE IF NOT EXISTS public_snapshots (
      key TEXT PRIMARY KEY, source_url TEXT NOT NULL, archive_url TEXT NOT NULL,
      snapshot_at TEXT NOT NULL, last_modified TEXT NOT NULL, payload_sha1 TEXT NOT NULL,
      snapshot_digest TEXT NOT NULL, confirmed_at TEXT, origin_digest TEXT
    );
    CREATE TABLE IF NOT EXISTS public_image_references (
      key TEXT PRIMARY KEY, page TEXT NOT NULL, page_digest TEXT NOT NULL,
      page_lastmod TEXT NOT NULL, witness_url TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS menu_sources (source_key TEXT PRIMARY KEY, node_key TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS menu_sources_by_node ON menu_sources(node_key);
    CREATE TABLE IF NOT EXISTS menu_occurrences (
      article_menu TEXT NOT NULL, node_key TEXT NOT NULL, PRIMARY KEY(article_menu,node_key)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS queue (
      key TEXT PRIMARY KEY, priority INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      available INTEGER NOT NULL DEFAULT 0, error TEXT
    );
    CREATE INDEX IF NOT EXISTS queue_priority ON queue(priority, available);
    CREATE INDEX IF NOT EXISTS queue_fifo ON queue(priority);
    CREATE INDEX IF NOT EXISTS queue_downloads ON queue(priority) WHERE key GLOB '/_beckhoff-downloads/*';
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

export function recordResource(r: Omit<Resource, "captured">) {
  db()
    .prepare(
      "INSERT OR REPLACE INTO resources(key,status,type,digest,size,location) VALUES(?,?,?,?,?,?)",
    )
    .run(r.key, r.status, r.type, r.digest, r.size, r.location);
}

export function sourceRevision(key: string) {
  const row = db().prepare("SELECT version FROM resource_revisions WHERE key=?").get(key);
  return row ? String(row.version) : null;
}

export function queueRevision(key: string, version: string, priority: number) {
  const sql = db();
  const marked = sql
    .prepare(
      `INSERT INTO revalidations(key,version) SELECT ?,?
    WHERE NOT EXISTS (SELECT 1 FROM resource_revisions WHERE key=? AND version>=?)
    ON CONFLICT(key) DO UPDATE SET version=excluded.version WHERE excluded.version>revalidations.version`,
    )
    .run(key, version, key, version);
  if (marked.changes)
    sql
      .prepare(
        `INSERT INTO queue(key,priority) VALUES(?,?)
      ON CONFLICT(key) DO UPDATE SET priority=min(queue.priority,excluded.priority),
        available=CASE WHEN queue.error IS NULL THEN queue.available ELSE 0 END, attempts=0, error=NULL`,
      )
      .run(key, priority);
}

export function finishCapture(key: string, version?: string) {
  const sql = db();
  if (version) {
    sql
      .prepare(
        `INSERT INTO resource_revisions(key,version) VALUES(?,?)
      ON CONFLICT(key) DO UPDATE SET version=max(resource_revisions.version,excluded.version)`,
      )
      .run(key, version);
    sql.prepare("DELETE FROM revalidations WHERE key=? AND version=?").run(key, version);
  }
  sql
    .prepare(
      "DELETE FROM queue WHERE key=? AND NOT EXISTS (SELECT 1 FROM revalidations WHERE key=?)",
    )
    .run(key, key);
}

export function fileOf(resource: Pick<Resource, "digest">) {
  return path.join(dataDir, "blobs", resource.digest.slice(0, 2), resource.digest);
}

export function queueWriter() {
  return db().prepare(`INSERT INTO queue (key,priority)
    SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM resources WHERE key=?)
    ON CONFLICT(key) DO UPDATE SET priority=excluded.priority WHERE excluded.priority<queue.priority`);
}

export const crawlLeaseMs = 150_000;

export function renewCrawlLease(key: string, previous: number, version?: string) {
  const next = Date.now() + crawlLeaseMs;
  const result = db()
    .prepare(`UPDATE queue SET available=? WHERE key=? AND available=?
      AND (SELECT version FROM revalidations WHERE key=queue.key) IS ?`)
    .run(next, key, previous, version ?? null);
  return result.changes ? next : previous;
}

export function statistics() {
  const one = (query: string) => Number(db().prepare(query).get()?.n ?? 0);
  const checkedAt = db()
    .prepare("SELECT value FROM settings WHERE key='sitemaps-checked'")
    .get()?.value;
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
  const files = db()
    .prepare(
      `SELECT count(*) FILTER (WHERE p.missing=0) AS complete, count(*) FILTER (WHERE p.missing=1) AS one
       FROM page_files p JOIN resources r ON r.key=p.page AND r.digest=p.digest
       JOIN sitemap s ON s.key=p.page WHERE p.missing IN (0,1)`,
    )
    .get()!;
  return {
    sitemapCheckedAt: checkedAt ? new Date(Number(checkedAt)).toISOString() : null,
    sitemapUrls: Number(counts.urls),
    sitemapPages: Number(counts.pages),
    sitemapDownloads: Number(counts.downloads),
    storedPages: Number(counts.storedPages),
    storedDownloads: Number(counts.storedDownloads),
    pagesWithAllDirectFiles: Number(files.complete),
    pagesMissingOneDirectFile: Number(files.one),
    pagesAwaitingSnapshotConfirmation: one(
      "SELECT count(*) n FROM public_snapshots WHERE confirmed_at IS NULL AND (key LIKE '%.htm' OR key LIKE '%.html')",
    ),
    downloadsAwaitingSnapshotConfirmation: one(
      "SELECT count(*) n FROM public_snapshots WHERE confirmed_at IS NULL AND (key LIKE '%.zip' OR key LIKE '%.pdf')",
    ),
    imagesAwaitingSnapshotConfirmation: one(
      "SELECT count(*) n FROM public_image_references JOIN public_snapshots USING(key) WHERE confirmed_at IS NULL",
    ),
    sourceRedirects: Number(counts.redirects),
    unavailableSitemapUrls: Number(counts.unavailable),
    archivedResources: one("SELECT count(*) n FROM resources WHERE status BETWEEN 200 AND 399"),
    sourceErrors: one("SELECT count(*) n FROM resources WHERE status>=400"),
    indexedArticles: one("SELECT count(*) n FROM indexed_articles"),
    queued: one("SELECT count(*) n FROM queue"),
    awaitingRevalidation: one("SELECT count(*) n FROM revalidations"),
    retrying: one("SELECT count(*) n FROM queue WHERE error IS NOT NULL"),
  };
}

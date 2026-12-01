import { db, lookup, type Resource } from "./db";
import { asSource, downloadMount, keyFor, siteUrl } from "./urls";

export const articlePath = /^\/content\/103[13]\/[^?#]+\.html?$/i;

function destination(resource?: Resource) {
  if (!resource?.location || resource.status < 300 || resource.status >= 400) return;
  const url = siteUrl(resource.location, asSource(resource.key));
  if (url) return keyFor(url);
}

function missingTarget(key: string, captured: Set<string>) {
  // Shared suffixes, including redirect loops, only need one traversal per page.
  while (!captured.has(key)) {
    const resource = lookup(key);
    if (!resource) return key;
    captured.add(key);
    const next = destination(resource);
    if (!next) return;
    key = next;
  }
}

export function forgetPageFiles(page: string) {
  const sql = db();
  sql.prepare("DELETE FROM captured_file_uses WHERE page=?").run(page);
  sql.prepare("DELETE FROM missing_files WHERE page=?").run(page);
  sql.prepare("DELETE FROM page_files WHERE page=?").run(page);
}

// Called in the same transaction that stores the source document. Keep the
// small outstanding set separate from the reverse index for changed redirects.
export function recordPageFiles(page: string, files: Set<string>) {
  const current = lookup(page);
  if (!current) return;
  const sql = db();
  forgetPageFiles(page);
  const missing = new Set<string>(),
    captured = new Set<string>();
  for (const file of files) {
    const target = missingTarget(file, captured);
    if (target) missing.add(target);
  }
  const pending = sql.prepare("INSERT INTO missing_files(page,file) VALUES(?,?)");
  for (const file of missing) pending.run(page, file);
  const known = sql.prepare("INSERT INTO captured_file_uses(page,file) VALUES(?,?)");
  for (const file of captured) known.run(page, file);
  sql
    .prepare("INSERT INTO page_files(page,digest,missing) VALUES(?,?,?)")
    .run(page, current.digest, missing.size);
}

export function resolvePageFile(key: string, previous?: Resource) {
  const sql = db();
  if (previous && destination(previous) !== destination(lookup(key))) {
    // A once-complete chain can acquire a different destination on revalidation.
    // Re-read just the articles which used any part of that chain.
    sql
      .prepare(
        "UPDATE page_files SET digest='' WHERE page IN (SELECT page FROM captured_file_uses WHERE file=?)",
      )
      .run(key);
  }
  if (!sql.prepare("SELECT 1 FROM missing_files WHERE file=? LIMIT 1").get(key)) return;
  const captured = new Set<string>();
  const target = missingTarget(key, captured);
  if (target === key) return;
  const known = sql.prepare(
    "INSERT OR IGNORE INTO captured_file_uses(page,file) SELECT page,? FROM missing_files WHERE file=?",
  );
  for (const file of captured) known.run(file, key);
  if (target) {
    sql
      .prepare(
        "INSERT OR IGNORE INTO missing_files(page,file) SELECT page,? FROM missing_files WHERE file=?",
      )
      .run(target, key);
  }
  // Two links may redirect to the same file. Count the unique edges after
  // inserting the target, excluding the edge about to be removed.
  sql
    .prepare(
      "UPDATE page_files SET missing=(SELECT count(*) FROM missing_files m WHERE m.page=page_files.page)-1 " +
        "WHERE page IN (SELECT page FROM missing_files WHERE file=?)",
    )
    .run(key);
  sql.prepare("DELETE FROM missing_files WHERE file=?").run(key);
}

export function lastFileToCapture(now: number) {
  return db()
    .prepare(
      "SELECT q.key,q.attempts FROM page_files p JOIN missing_files m ON m.page=p.page " +
        "JOIN queue q ON q.key=m.file WHERE p.missing=1 AND p.digest<>'' AND q.available<=? " +
        `AND q.key NOT GLOB '${downloadMount}/*' GROUP BY q.key ORDER BY count(*) DESC,q.priority,q.rowid LIMIT 1`,
    )
    .get(now);
}

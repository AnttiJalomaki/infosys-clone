import { db, lookup, transaction, type Resource } from "../src/mirror/db";
import { discover } from "../src/mirror/discover";
import { resolvePageFile } from "../src/mirror/page-files";
import { readText } from "../src/mirror/store";

let afterPage = "";

// Use the enforced wait between public requests to index documents captured
// by earlier versions. A concurrent capture always wins over a stale read.
export async function indexPageFileBatch() {
  const sql = db();
  const rows = sql
    .prepare(
      "SELECT r.* FROM resources r LEFT JOIN page_files p ON p.page=r.key " +
        "WHERE r.key>? AND r.key GLOB '/content/103[13]/*' AND r.key NOT GLOB '*[?#]*' " +
        "AND (r.key LIKE '%.htm' OR r.key LIKE '%.html') AND r.status=200 AND r.type LIKE '%html%' " +
        "AND (p.page IS NULL OR p.digest<>r.digest) ORDER BY r.key LIMIT 32",
    )
    .all(afterPage) as unknown as Resource[];
  const markup = await Promise.all(rows.map((r) => readText(r)));
  const repaired = transaction(() => {
    for (const [i, r] of rows.entries()) {
      const current = lookup(r.key);
      if (current?.digest === r.digest && current.status === 200 && current.type === r.type)
        discover(r.key, r.type, markup[i], r.status, { linksOnly: true });
    }
    // A previous collector process can finish a transfer during an upgrade.
    if (rows.length) return 0;
    const captured = sql
      .prepare(
        "SELECT DISTINCT m.file FROM missing_files m JOIN resources r ON r.key=m.file LIMIT 64",
      )
      .all();
    for (const row of captured) resolvePageFile(String(row.file));
    return captured.length;
  });
  afterPage = rows.at(-1)?.key ?? "";
  return rows.length !== 0 || repaired === 64;
}

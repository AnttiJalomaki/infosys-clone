import { db, lookup, transaction, type Resource } from "../src/mirror/db";
import { discover } from "../src/mirror/discover";
import { readText } from "../src/mirror/store";

// Older archives kept the original HTML. Recover its downloadable links
// without refetching those documents or changing the search index.
export async function revisitAttachmentLinks() {
  const sql = db();
  const marker = "attachment-links-v1";
  const cursor = () =>
    String(sql.prepare("SELECT value FROM settings WHERE key=?").get(marker)?.value ?? "");
  const advance = sql.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)");
  const batch = sql.prepare(
    "SELECT * FROM resources WHERE key>? AND status IN (200,404,410) " +
      "AND (type LIKE '%html%' OR type LIKE '%css%' OR type LIKE '%svg%') ORDER BY key LIMIT 100",
  );
  const relevant =
    /(?:download\.beckhoff\.com|infosys\.beckhoff\.de|bkinfosys\.beckhoff\.com|\.(?:zip|t[spn]zip|pdf|exe|xlsx?|mp4)\b)/i;
  for (;;) {
    const start = cursor();
    if (start === "complete") return;
    const rows = batch.all(start) as unknown as Resource[];
    const documents: { r: Resource; text: string }[] = [];
    for (const r of rows) {
      const text = await readText(r);
      if (relevant.test(text)) documents.push({ r, text });
    }
    transaction(() => {
      if (cursor() !== start) return;
      for (const { r, text } of documents) {
        const current = lookup(r.key);
        if (current?.digest === r.digest && current.status === r.status && current.type === r.type)
          discover(r.key, r.type, text, r.status, { linksOnly: true });
      }
      advance.run(marker, rows.at(-1)?.key ?? "complete");
    });
  }
}

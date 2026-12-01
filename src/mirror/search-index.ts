import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type { CheerioAPI } from "cheerio";
import { db } from "./db";

export function removeArticle(key: string) {
  const sql = db();
  const old = sql.prepare("SELECT article_rowid FROM indexed_articles WHERE key=?").get(key);
  if (!old) return;
  sql.prepare("DELETE FROM articles WHERE rowid=?").run(old.article_rowid);
  sql.prepare("DELETE FROM indexed_articles WHERE key=?").run(key);
}

export function indexArticle(key: string, title: string, body: string) {
  const sql = db();
  removeArticle(key);
  const row = sql
    .prepare("INSERT INTO articles(key,title,body) VALUES(?,?,?)")
    .run(key, title, body);
  sql.prepare("INSERT INTO indexed_articles VALUES(?,?)").run(key, row.lastInsertRowid);
}

export function indexHtml(key: string, $: CheerioAPI) {
  const title =
    $("title").first().text().trim() ||
    $("h1,h2,.heading")
      .map((_, el) => $(el).text().trim())
      .get()
      .filter(Boolean)
      .slice(0, 2)
      .join(" | ") ||
    $("img[alt]").first().attr("alt") ||
    path.basename(key);
  $("script,style,noscript").remove();
  $("p,li,h1,h2,h3,h4,div,td,th,br").after(" ");
  indexArticle(key, title, $("body").text().replace(/\s+/g, " ").trim());
}

export async function pdfText(file: string, key: string) {
  const name = decodeURIComponent(path.basename(key.split("?")[0]));
  try {
    const { stdout } = await promisify(execFile)("pdftotext", ["-q", "-enc", "UTF-8", file, "-"], {
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    const title =
      stdout
        .split(/\r?\n/)
        .find((line) => line.trim())
        ?.trim() || name;
    return { title, body: name + " " + stdout.replace(/\s+/g, " ").trim() };
  } catch {
    // An image-only or protected PDF is still searchable by its file name.
    return { title: name, body: "" };
  }
}

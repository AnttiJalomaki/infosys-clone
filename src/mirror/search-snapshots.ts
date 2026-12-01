import { load } from "cheerio";
import { db } from "./db";
import { searchPage, siteUrl, source } from "./urls";

export interface SearchSnapshot {
  panel: string;
  message: string;
}
function snapshots() {
  const sql = db();
  sql.exec(
    "CREATE TABLE IF NOT EXISTS search_snapshots (key TEXT PRIMARY KEY, panel TEXT NOT NULL, message TEXT NOT NULL, captured TEXT DEFAULT CURRENT_TIMESTAMP)",
  );
  return sql;
}
function snapshotKey(lang: string, query: string, steps: string[]) {
  return JSON.stringify([lang, query, ...steps]);
}
export function savedSearch(lang: string, query: string, steps: string[]) {
  return snapshots()
    .prepare("SELECT panel,message FROM search_snapshots WHERE key=?")
    .get(snapshotKey(lang, query, steps)) as unknown as SearchSnapshot | undefined;
}

function control(value: string) {
  const option = value.match(/WebForm_PostBackOptions\("([^"]+)",\s*"([^"]*)"/);
  const postback = value.match(/__doPostBack\('([^']+)',\s*'([^']*)'/);
  const parts = option || postback;
  return parts && (parts[2] ? parts[1] + "~" + parts[2] : parts[1]);
}

// Capture an ordinary, anonymous Web Forms session on explicit request. Only
// the result markup is saved. Its session cookie and view state stay in memory.
export async function captureSearch(lang: string, query: string, steps: string[]) {
  if (!["de", "en"].includes(lang) || !query.trim() || query.length > 256 || steps.length > 32)
    throw new Error("Invalid search");
  const url = source + searchPage + "?lg=" + lang;
  let cookie = "";
  async function submit(data?: URLSearchParams) {
    const response = await fetch(url, {
      method: data ? "POST" : "GET",
      body: data,
      redirect: "error",
      cache: "no-store",
      headers: cookie ? { cookie } : {},
      signal: AbortSignal.timeout(45_000),
    });
    if (!response.ok) throw new Error("Search returned HTTP " + response.status);
    const received = response.headers
      .getSetCookie()
      .map((line) => line.split(";")[0])
      .join("; ");
    if (received) cookie = received;
    const markup = load(await response.text());
    if (!markup("#beckhoffsearch").length) throw new Error("Unexpected search response");
    return markup;
  }
  let doc = await submit();
  for (let i = 0; i <= steps.length; i++) {
    const data = new URLSearchParams();
    doc("form input[type=hidden][name]").each((_, el) => {
      data.set(doc(el).attr("name")!, doc(el).attr("value") || "");
    });
    data.set("solr_contentText", query);
    if (!i) {
      data.set("button1.x", "5");
      data.set("button1.y", "5");
    } else {
      const action = steps[i - 1];
      const element = doc("#searchResult [href],#searchResult [onclick]")
        .toArray()
        .find((el) => control(doc(el).attr("href") || doc(el).attr("onclick") || "") === action);
      if (!element) throw new Error("Unknown result control");
      const [target, arg = ""] = action.split("~");
      if (doc(element).is("input[type=image]")) {
        data.set(target + ".x", "5");
        data.set(target + ".y", "5");
      } else {
        data.set("__EVENTTARGET", target);
        data.set("__EVENTARGUMENT", arg);
      }
    }
    doc = await submit(data);
    const panel = doc("#searchResult").prop("outerHTML") || "";
    const message = doc("#ErrorLabel").text();
    if (!panel && !message)
      throw new Error("The search response contained no results panel or status");
    snapshots()
      .prepare("INSERT OR REPLACE INTO search_snapshots(key,panel,message) VALUES(?,?,?)")
      .run(snapshotKey(lang, query, steps.slice(0, i)), panel, message);
  }
  return savedSearch(lang, query, steps)!;
}

export function searchPanel(
  snapshot: SearchSnapshot,
  lang: string,
  query: string,
  steps: string[],
) {
  const $ = load(snapshot.panel, null, false);
  $("#searchResult [href], #searchResult [onclick]").each((_, el) => {
    const node = $(el),
      href = node.attr("href") || "";
    const action = control(href || node.attr("onclick") || "");
    if (action) {
      const params = new URLSearchParams({ lg: lang, q: query });
      for (const step of [...steps, action]) params.append("step", step);
      const target = searchPage + "?" + params.toString();
      if (node.is("a")) node.attr("href", target);
      else
        node.attr("onclick", "window.location.assign(" + JSON.stringify(target) + ");return false");
    } else if (href && !href.startsWith("#")) {
      const url = siteUrl(href, source + searchPage);
      if (url) node.attr("href", url.pathname + url.search + url.hash);
    }
  });
  return $.html();
}

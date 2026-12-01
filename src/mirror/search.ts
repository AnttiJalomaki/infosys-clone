import { load } from "cheerio";
import { captureSearch, savedSearch, searchPanel } from "./search-snapshots";
import { db } from "./db";
import { getResource, readText } from "./store";
import { htmlEscape as esc, searchPage, source } from "./urls";

function words(input: string) {
  return (
    input
      .slice(0, 256)
      .match(/[\p{L}\p{N}_]+/gu)
      ?.slice(0, 20) || []
  );
}

function terms(input: string) {
  return words(input)
    .map((word) => '"' + word + '"*')
    .join(" AND ");
}

const output = (body: string, type = "text/html") =>
  new Response(body, {
    headers: { "content-type": type + "; charset=utf-8", "cache-control": "no-store" },
  });

function results(query: string, language: string, page: number, both: boolean) {
  const german = language === "de";
  const prefix = both ? "/content/%" : "/content/" + (german ? "1031" : "1033") + "/%";
  const match = terms(query);
  const sql = db();
  const where = " FROM articles WHERE articles MATCH ? AND key LIKE ?";
  const count = match ? Number(sql.prepare("SELECT count(*) n" + where).get(match, prefix)?.n) : 0;
  const pages = Math.ceil(count / 10);
  page = Math.max(1, Math.min(page, pages));
  const rows = count
    ? sql
        .prepare(
          "SELECT key,title,snippet(articles,2,char(1),char(2),'…',36) excerpt" +
            where +
            " ORDER BY bm25(articles,0,4,1),rowid LIMIT 10 OFFSET ?",
        )
        .all(match, prefix, (page - 1) * 10)
    : [];
  const pageLink = (n: number, all = both) =>
    "?" +
    new URLSearchParams({
      lg: language,
      q: query,
      page: String(n),
      ...(all ? { all: "1" } : {}),
    }).toString();
  const items = rows
    .map((row) => {
      const key = esc(String(row.key));
      const snippet = esc(String(row.excerpt))
        .replaceAll("\x01", "<em>")
        .replaceAll("\x02", "</em>");
      return `<li class="search-list-item"><a class="search-list-item-anchor" target="main" href="${key}"><h3 class="search-list-item-headline">${esc(String(row.title))}</h3><p class="search-list-item-text">${snippet}</p><p class="search-list-item-path">${source}${key}</p></a></li>`;
    })
    .join("");
  const first = Math.max(1, Math.min(page - 4, pages - 9));
  const pagination = Array.from({ length: Math.min(10, pages) }, (_, i) => {
    const n = first + i;
    return `<li><a class="${n === page ? "aspNetDisabled " : ""}search-list-pagination-link" href="${esc(pageLink(n))}">${n}</a></li>`;
  }).join("");
  return `<div id="searchResult" class="content-cols content-2-cols margin_top_0 margin_bottom_1"><div class="col-padding-first floatLeft" style="width:557px"><div class="col-inner"><div class="search-list"><ul class="search-list-content"><li class="search-list-header">${german ? "Ergebnisse" : "Results"}: ${count}</li>${items}</ul><ul class="search-list-pagination">${pagination}</ul></div></div></div><div class="col-padding-last floatLeft" style="width:172px"><div class="col-inner"><div class="search-filter-panel-headline"><h4>Filter</h4></div><ul class="search-filter"><li class="search-filter-item"><a class="search-filter-anchor" href="${esc(pageLink(1, !both))}">${german ? "Sprache" : "Language"}: ${both ? "*" : language}</a></li><li class="search-filter-item">Domain: infosys.beckhoff.com</li></ul></div></div><div class="clearLeft"></div></div>`;
}

export async function searchResponse(req: Request, url: URL, offline: boolean) {
  const p = url.searchParams;
  const pathname = url.pathname.toLowerCase();
  if (pathname === "/search/solrproxy.aspx") {
    const prefix = p.get("facet.prefix") || "";
    const callback = p.get("json.wrf") || "";
    const match = terms(prefix);
    const lang = p.get("fq")?.includes(":de") ? "1031" : "1033";
    const rows = match
      ? db()
          .prepare(
            "SELECT title FROM articles WHERE articles MATCH ? AND key LIKE ? ORDER BY rank LIMIT 100",
          )
          .all(match, "/content/" + lang + "/%")
      : [];
    const suggestions = new Set(
      rows.flatMap((r) =>
        words(String(r.title)).filter((w) => w.toLowerCase().startsWith(prefix.toLowerCase())),
      ),
    );
    const json = JSON.stringify({
      facet_counts: { facet_fields: { content: [...suggestions].sort().slice(0, 10) } },
    });
    return /^[\w$]+$/.test(callback)
      ? output(callback + "(" + json + ")", "application/javascript")
      : output(json, "application/json");
  }
  if (pathname !== searchPage) return;
  const language = p.get("lg") === "de" ? "de" : "en";
  let query = p.get("q") || "";
  if (req.method === "POST") query = String((await req.formData()).get("solr_contentText") || "");
  const template = await readText(await getResource(searchPage + "?lg=" + language, offline));
  // Retain the published form, jQuery UI and styles. Submit to the on-disk
  // index instead of sending a search term to Web Forms or its analytics.
  const $ = load(template);
  $("script").each((_, el) => {
    const script = $(el);
    const src = script.attr("src");
    if (src ? !/jquery/i.test(src) : !script.text().includes("monkeyPatchAutocomplete"))
      script.remove();
  });
  const form = $("form").removeAttr("onsubmit").attr({ method: "get", action: searchPage });
  form.find('input[type="hidden"]').remove();
  form.prepend('<input type="hidden" name="lg" value="' + language + '">');
  $("#button1").removeAttr("onclick");
  $("#solr_contentText").attr("name", "q").attr("value", query);
  if (query) {
    const steps = p.getAll("step");
    let snapshot = savedSearch(language, query, steps);
    if (!snapshot && !offline && process.env.INFOSYS_LIVE_SEARCH === "1") {
      snapshot = await captureSearch(language, query, steps).catch(() => undefined);
    }
    if (snapshot) {
      $("#suggestbox").after(searchPanel(snapshot, language, query, steps));
      $("#ErrorLabel").text(snapshot.message);
    } else {
      const pager = steps.at(-1)?.match(/^pageLinks\$ctl(\d+)/);
      const page = pager ? 1 + Number(pager[1]) : Number.parseInt(p.get("page") || "1", 10) || 1;
      $("#suggestbox").after(
        results(query, language, page, p.get("all") === "1" || steps.includes("filter_lang")),
      );
    }
  }
  $("body").append(
    '<script>$(function () { pageLoad(); document.getElementById("solr_contentText").focus(); });</script>',
  );
  return output($.html());
}

import { load } from "cheerio";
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
    headers: {
      "content-type": type + "; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy":
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'self'",
    },
  });

function results(query: string, language: string, params: URLSearchParams) {
  const german = language === "de";
  const prefix = params.has("all") ? "/content/%" : "/content/" + (german ? "1031" : "1033") + "/%";
  const match = terms(query);
  const category = params.get("category") || "";
  const format = params.get("format") || "";
  const sql = db();
  const categoryExpr =
    "CASE WHEN articles.key LIKE '%/bkproductinfosys/%' THEN 'product' ELSE 'doc' END";
  const formatExpr = "CASE WHEN articles.key LIKE '%.pdf' THEN 'pdf' ELSE 'html' END";
  const where = " WHERE articles MATCH ? AND articles.key LIKE ?";
  const facets = match
    ? sql
        .prepare(
          "SELECT " +
            categoryExpr +
            " category," +
            formatExpr +
            " format,count(*) n FROM articles" +
            where +
            " GROUP BY 1,2",
        )
        .all(match, prefix)
    : [];
  const count = facets
    .filter((f) => (!category || f.category === category) && (!format || f.format === format))
    .reduce((n, f) => n + Number(f.n), 0);
  const pages = Math.ceil(count / 10);
  const page = Math.max(1, Math.min(Number.parseInt(params.get("page") || "1", 10) || 1, pages));
  const rows = count
    ? sql
        .prepare(
          `SELECT articles.key, highlight(articles,1,char(1),char(2)) title,
    snippet(articles,2,char(1),char(2),'…',36) excerpt, resources.size, sitemap.lastmod FROM articles
    JOIN resources ON resources.key=articles.key LEFT JOIN sitemap ON sitemap.key=articles.key
    ${where} AND (?='' OR ${categoryExpr}=?) AND (?='' OR ${formatExpr}=?)
    ORDER BY bm25(articles,0,4,1),articles.rowid LIMIT 10 OFFSET ?`,
        )
        .all(match, prefix, category, category, format, format, (page - 1) * 10)
    : [];

  function link(changes: Record<string, string | null>) {
    const p = new URLSearchParams({ lg: language, q: query });
    for (const k of ["all", "category", "format"]) if (params.get(k)) p.set(k, params.get(k)!);
    for (const [k, v] of Object.entries(changes)) {
      if (v === null) p.delete(k);
      else p.set(k, v);
    }
    return "?" + esc(p.toString());
  }
  const highlighted = (v: unknown) =>
    esc(String(v)).replaceAll("\x01", "<em>").replaceAll("\x02", "</em>");
  const items = rows
    .map((r) => {
      const key = esc(String(r.key)),
        date = String(r.lastmod || "")
          .slice(0, 10)
          .split("-")
          .reverse()
          .join(german ? "." : "/");
      const fileInfo = (date ? date + " - " : "") + Math.ceil(Number(r.size) / 1024) + " kB";
      return `<li class="search-list-item"><a class="search-list-item-anchor" target="main" href="${key}">
      <h3 class="search-list-item-headline">${highlighted(r.title)}</h3><p class="search-list-item-text">${highlighted(r.excerpt)}</p>
      <p class="search-list-item-path">${source}${key}</p><p class="search-list-item-file-info">${fileInfo}</p></a></li>`;
    })
    .join("");
  const first = Math.floor((page - 1) / 10) * 10 + 1;
  const pagination = Array.from(
    { length: Math.min(10, Math.max(0, pages - first + 1)) },
    (_, i) => {
      const n = first + i;
      return `<li><a class="${n === page ? "aspNetDisabled " : ""}search-list-pagination-link" href="${link({ page: String(n) })}">${n}</a></li>`;
    },
  ).join("");
  function arrow(n: number, role: string) {
    return `<li><a href="${link({ page: String(n) })}"><img class="search-list-pagination-${role}" src="img/bullet-pagination-${role}.gif" alt="${role}"></a></li>`;
  }
  const controls =
    (first > 1 ? arrow(1, "first") + arrow(first - 1, "prev") : "") +
    pagination +
    (first + 10 <= pages ? arrow(first + 10, "next") + arrow(pages, "last") : "");
  function filterLink(label: string, changes: Record<string, string | null>) {
    return `<li class="search-filter-item"><a class="search-filter-anchor" href="${link(changes)}">${esc(label)}</a></li>`;
  }
  const categoryNames: Record<string, string> = {
    doc: german ? "Dokumentation" : "Documentation",
    product: german ? "Produktinformation" : "Product information",
  };
  function facetGroup(name: "category" | "format", heading: string) {
    const options = new Map<string, number>();
    for (const f of facets) {
      if (
        (name === "category" && format && format !== f.format) ||
        (name === "format" && category && category !== f.category)
      )
        continue;
      const k = String(f[name]);
      options.set(k, (options.get(k) || 0) + Number(f.n));
    }
    if (!options.size) return "";
    const entries = [...options]
      .map(([key, n]) => filterLink((categoryNames[key] || key) + " (" + n + ")", { [name]: key }))
      .join("");
    return `<ul class="search-filter"><li class="search-filter-item search-filter-item-headline"><span class="search-filter-item-inner"><h4>${heading}</h4></span></li>${entries}</ul>`;
  }
  const active =
    (!params.has("all")
      ? filterLink((german ? "Sprache" : "Language") + ": " + language, { all: "1" })
      : "") +
    '<li class="search-filter-item"><span class="search-filter-anchor">Domain: infosys.beckhoff.com</span></li>' +
    (category ? filterLink(categoryNames[category] || category, { category: null }) : "") +
    (format ? filterLink(format, { format: null }) : "");
  return `<div id="searchResult" class="content-cols content-2-cols margin_top_0 margin_bottom_1">
    <div class="col-padding-first floatLeft" style="width:557px"><div class="col-inner"><div class="search-list">
      <ul class="search-list-content"><li class="search-list-header">${german ? "Ergebnisse" : "Results"}: ${count}</li>${items}</ul>
      <ul class="search-list-pagination">${controls}</ul></div></div></div>
    <div class="col-padding-last floatLeft" style="width:172px"><div class="col-inner">
      <div class="search-filter-panel-headline"><h4>Filter</h4></div><ul class="search-filter">${active}
      <li class="search-filter-item" style="padding-top:8px;padding-bottom:10px;display:block"><a href="${link({ all: "1", category: null, format: null })}">${german ? "Alle Filter löschen" : "delete all filter"}</a></li></ul>
      <div class="search-filter-panel-headline"><h4>${german ? "Suche eingrenzen" : "Limit Search"}</h4></div>
      ${facetGroup("category", german ? "Kategorie" : "Category")}${facetGroup("format", german ? "Dokumenttyp" : "Document type")}
    </div></div><div class="clearLeft"></div></div>`;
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
  if (query) $("#suggestbox").after(results(query, language, p));
  $("body").append(
    '<script>$(function () { pageLoad(); document.getElementById("solr_contentText").focus(); });</script>',
  );
  return output($.html());
}

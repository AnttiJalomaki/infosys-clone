import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { load } from "cheerio";

test("the first search and its suggestions work without an upstream connection", async (t) => {
  const previousDirectory = process.env.INFOSYS_DATA_DIR;
  const directory = await mkdtemp(path.join(tmpdir(), "infosys-search-"));
  process.env.INFOSYS_DATA_DIR = directory;
  const previousFetch = globalThis.fetch;
  let outbound = 0;
  globalThis.fetch = async () => {
    outbound++;
    throw new Error("Search contacted the network");
  };
  t.after(async () => {
    globalThis.fetch = previousFetch;
    if (previousDirectory === undefined) delete process.env.INFOSYS_DATA_DIR;
    else process.env.INFOSYS_DATA_DIR = previousDirectory;
    await rm(directory, { recursive: true, force: true });
  });
  const { serve } = await import("../src/mirror/response");
  const { archive } = await import("../src/mirror/store");
  const request = (url: string) => serve(new Request("http://127.0.0.1" + url));

  for (const [language, heading] of [["en", "Results"], ["de", "Ergebnisse"]]) {
    const response = await request("/search/default.aspx?lg=" + language + "&q=LocalOnly");
    assert.equal(response.status, 200);
    const $ = load(await response.text());
    assert.equal($(".search-list-header").text(), heading + ": 0");
    assert.equal($("form").attr("action"), "/search/default.aspx");
    assert.equal($('input[name="q"]').attr("value"), "LocalOnly");
  }
  assert.equal((await request("/search-ui/absent-image.gif")).status, 404);
  const key = "/content/1033/example/one.html";
  await archive(key, Readable.from(["<title>LocalOnly</title><p>First article</p>"]), "text/html");
  const $ = load(await (await request("/search/default.aspx?lg=en&q=LocalO")).text());
  assert.equal($(".search-list-item-anchor").attr("href"), key);
  const suggestions = await (await request("/search/SolrProxy.aspx?facet.prefix=LocalO")).json();
  assert.deepEqual(suggestions.facet_counts.facet_fields.content, ["LocalOnly"]);
  assert.equal(outbound, 0);
});

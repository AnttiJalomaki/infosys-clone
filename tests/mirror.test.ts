import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { load } from "cheerio";

test("an isolated offline archive", async (t) => {
  const previousDirectory = process.env.INFOSYS_DATA_DIR;
  const directory = await mkdtemp(path.join(tmpdir(), "infosys-test-"));
  process.env.INFOSYS_DATA_DIR = directory;
  const { serve } = await import("../src/mirror/response");
  const { archive } = await import("../src/mirror/store");
  const { db, lookup } = await import("../src/mirror/db");
  const { rendersAsPage, responsePair } = await import("../scripts/responses");
  const previousFetch = globalThis.fetch;
  const local = "http://127.0.0.1";
  let outbound = 0;
  const loopback: typeof fetch = async (input, options) => {
    const request = new Request(input, options);
    if (new URL(request.url).origin === local) return serve(request);
    outbound++;
    throw new Error("The offline test contacted the network");
  };
  globalThis.fetch = loopback;
  t.after(async () => {
    globalThis.fetch = previousFetch;
    db().close();
    if (previousDirectory === undefined) delete process.env.INFOSYS_DATA_DIR;
    else process.env.INFOSYS_DATA_DIR = previousDirectory;
    await rm(directory, { recursive: true, force: true });
  });
  const request = (url: string, options?: RequestInit) => serve(new Request(local + url, options));
  const check = (key: string) => responsePair(key, local, "archive", false);

  await t.test("the first search and suggestions use only available documents", async () => {
    for (const [language, heading] of [
      ["en", "Results"],
      ["de", "Ergebnisse"],
    ]) {
      const response = await request("/search/default.aspx?lg=" + language + "&q=LocalOnly");
      assert.equal(response.status, 200);
      const $ = load(await response.text());
      assert.equal($(".search-list-header").text(), heading + ": 0");
      assert.equal($("form").attr("action"), "/search/default.aspx");
      assert.equal($('input[name="q"]').attr("value"), "LocalOnly");
    }
    assert.equal((await request("/search-ui/absent-image.gif")).status, 404);
    const key = "/content/1033/example/one.html";
    await archive(
      key,
      Readable.from(["<title>LocalOnly</title><p>First article</p>"]),
      "text/html",
    );
    const results = () =>
      request("/search/default.aspx?lg=en&q=LocalO")
        .then((r) => r.text())
        .then(load);
    const suggestions = () =>
      request("/search/SolrProxy.aspx?facet.prefix=LocalO").then((r) => r.json());
    assert.equal((await results())(".search-list-item-anchor").attr("href"), key);
    assert.deepEqual((await suggestions()).facet_counts.facet_fields.content, ["LocalOnly"]);

    const gone =
      '<title>Gone</title><script src="/includes/styles.js"></script><img src="/gone.jpg">';
    await archive(key, Readable.from([gone]), "text/html", 410);
    assert.equal((await results())(".search-list-header").text(), "Results: 0");
    assert.deepEqual((await suggestions()).facet_counts.facet_fields.content, []);
    assert.ok(rendersAsPage(key, lookup(key)));
    const queued = db().prepare("SELECT key FROM queue WHERE key=?");
    assert.ok(queued.get("/gone.jpg"));
    assert.ok(queued.get("/english.php?content=..%2Fcontent%2F1033%2Fexample%2Fone.html&id="));
  });

  await t.test("redirects preserve their status, destination, fragment and body", async () => {
    const key = "/redirect.html";
    const target = "/content/1033/example/next.html?id=7#setup";
    await archive(
      key,
      Readable.from(["Moved"]),
      "text/plain",
      301,
      "http://infosys.beckhoff.com" + target,
    );
    const response = await request(key);
    assert.equal(response.status, 301);
    assert.equal(response.headers.get("location"), target);
    assert.equal(await response.text(), "Moved");
    assert.ok(
      db().prepare("SELECT 1 FROM queue WHERE key=?").get("/content/1033/example/next.html"),
    );
    assert.ok((await check(key)).passed);
    await archive(key, Readable.from([]), "text/html", 302, "https://www.beckhoff.com/en-en/");
    assert.equal((await request(key)).headers.get("location"), "https://www.beckhoff.com/en-en/");
    assert.ok((await check(key)).passed);
  });

  await t.test("unavailable assets keep their real status and bytes", async () => {
    const key = "/missing.gif";
    const resource = await archive(key, Readable.from(["Missing image"]), "text/plain", 404);
    assert.equal(rendersAsPage(key, resource), false);
    const response = await request(key, {
      headers: { "if-none-match": '"' + resource.digest + '"' },
    });
    assert.equal(response.status, 404);
    assert.equal(await response.text(), "Missing image");
    assert.ok((await check(key)).passed);
    globalThis.fetch = async (input, init) => {
      const received = await loopback(input, init);
      return new Response(received.body, {
        status: 200,
        headers: received.headers,
      });
    };
    try {
      assert.equal((await check(key)).passed, false);
    } finally {
      globalThis.fetch = loopback;
    }
  });
  assert.equal(outbound, 0);
});

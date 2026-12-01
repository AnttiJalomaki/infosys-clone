import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, get } from "node:http";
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

  await t.test(
    "a failed CDX page preserves earlier records and resumes from the immutable cache",
    async () => {
      const { readPublishedCdx } = await import("../scripts/public-archives");
      await mkdir(path.join(directory, "public-indexes"), { recursive: true });
      const row = (n: number) => ({
        url: "https://infosys.beckhoff.com/content/1033/docs/" + n + ".html",
        timestamp: "20261003000000",
        status: "200",
        digest: "A".repeat(32),
        filename: "collection.warc.gz",
      });
      let failing = true,
        firstReads = 0;
      globalThis.fetch = async (input) => {
        const u = new URL(new Request(input).url);
        assert.equal(u.searchParams.get("url"), "infosys.beckhoff.com/*");
        if (u.searchParams.has("showNumPages")) return Response.json({ pages: 2 });
        if (u.searchParams.get("page") === "1")
          return failing ? new Response("error", { status: 500 }) : Response.json(row(2));
        firstReads++;
        return Response.json(row(1));
      };
      const partial: string[] = [];
      const read = () =>
        readPublishedCdx("CC-MAIN-2026-01", true, async (rows) => {
          partial.push(...rows.map((r) => r.url));
        });
      try {
        await assert.rejects(read(), /HTTP 500/);
        assert.deepEqual(partial, [row(1).url]);
        failing = false;
        assert.deepEqual(
          (await read()).map((r) => r.url),
          [row(1).url, row(2).url],
        );
        assert.equal(firstReads, 1);
      } finally {
        globalThis.fetch = loopback;
      }
    },
  );

  await t.test("the final shared file opens both articles and follows redirects", async () => {
    const { lastFileToCapture } = await import("../src/mirror/page-files");
    const { indexPageFileBatch } = await import("../scripts/page-files");
    const sql = db();
    const base = "/content/1033/page-files/";
    const put = (key: string, text: string, status = 200) =>
      archive(base + key, Readable.from([text]), "text/html", status);
    const count = (name: string) => sql.prepare("SELECT missing FROM page_files WHERE page=?")
      .get(base + name)?.missing;
    await put("one.html", '<img src="diagram.png"><a href="other.html">Another page</a>');
    await put("two.html", '<img src="diagram.png"><img src="redirect.png"><img src="diagram.png">');
    await archive(base + "redirect.png", Readable.from([]), "text/plain", 302, "diagram.png");
    assert.equal(count("one.html"), 1);
    assert.equal(count("two.html"), 1);
    assert.equal(lastFileToCapture(Date.now())?.key, base + "diagram.png");
    sql.prepare("UPDATE queue SET available=? WHERE key=?").run(Date.now() + 60_000, base + "diagram.png");
    assert.equal(lastFileToCapture(Date.now()), undefined);
    sql.prepare("UPDATE queue SET available=0 WHERE key=?").run(base + "diagram.png");
    await archive(base + "diagram.png", Readable.from(["png"]), "image/png");
    assert.equal(count("one.html"), 0);
    assert.equal(count("two.html"), 0);
    await archive(base + "redirect.png", Readable.from([]), "text/plain", 302, "new.png");
    while (await indexPageFileBatch()) { /* drain the backfill */ }
    assert.equal(count("one.html"), 0);
    assert.equal(count("two.html"), 1);
    assert.equal(lastFileToCapture(Date.now())?.key, base + "new.png");
    await archive(base + "new.png", Readable.from(["new png"]), "image/png");
    assert.equal(count("two.html"), 0);
    await put("one.html", '<a href="example.zip">Download</a>');
    assert.equal(count("one.html"), 1);
    const page = base + "one.html";
    sql.prepare("DELETE FROM page_files WHERE page=?").run(page);
    sql.prepare("DELETE FROM missing_files WHERE page=?").run(page);
    assert.ok(await indexPageFileBatch());
    assert.equal(lastFileToCapture(Date.now())?.key, base + "example.zip");
    await put("one.html", "<title>Gone</title>", 410);
    assert.equal(count("one.html"), undefined);
    assert.equal(lastFileToCapture(Date.now()), undefined);
  });

  await t.test(
    "snapshot imports yield to live captures, leases and new sitemap dates",
    async () => {
      const sql = db();
      const key = "/content/1033/bulk/one.html";
      const snapshot = {
        sourceUrl: "https://infosys.beckhoff.com" + key,
        archiveUrl: "https://web.archive.org/example",
        snapshotAt: "2026-08-03T00:00:00Z",
        lastModified: "Sun, 02 Aug 2026 13:15:00 GMT",
        payloadSha1: "A".repeat(32),
      };
      const insert = () =>
        archive(
          key,
          Readable.from(["<html><title>Bulk</title></html>"]),
          "text/html",
          200,
          null,
          undefined,
          undefined,
          snapshot,
        );
      sql.prepare("INSERT INTO sitemap VALUES(?,?)").run(key, "2026-08-03");
      await assert.rejects(insert);
      sql.prepare("UPDATE sitemap SET lastmod=? WHERE key=?").run("2026-08-02", key);
      sql
        .prepare("INSERT INTO queue(key,priority,available) VALUES(?,50,?)")
        .run(key, Date.now() + 60000);
      await assert.rejects(insert);
      sql.prepare("UPDATE queue SET available=0 WHERE key=?").run(key);
      const original = await insert();
      assert.ok(sql.prepare("SELECT 1 FROM indexed_articles WHERE key=?").get(key));
      const pending = sql.prepare("SELECT version FROM revalidations WHERE key=?").get(key)!;
      await archive(
        key,
        Readable.from(["<html><title>Live revision</title></html>"]),
        "text/html",
        200,
        null,
        String(pending.version),
      );
      const live = lookup(key)!;
      assert.notEqual(original.digest, live.digest);
      assert.equal((await insert()).digest, live.digest);
      const proof = sql.prepare("SELECT * FROM public_snapshots WHERE key=?").get(key)!;
      assert.equal(proof.snapshot_digest, original.digest);
      assert.equal(proof.origin_digest, live.digest);
      assert.ok(proof.confirmed_at);
      assert.equal(
        sql.prepare("SELECT version FROM revalidations WHERE key=?").get(key),
        undefined,
      );
      sql.prepare("DELETE FROM sitemap WHERE key=?").run(key);
    },
  );

  await t.test("the file endpoint releases a download when its HTTP client has already left", async () => {
    const { default: siteFile } = await import("../src/pages/api/site-file");
    const key = "/connection.bin";
    await archive(key, Readable.from(["0123456789"]), "application/octet-stream");
    const accepted = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const server = createServer(async (req, res) => {
      const abandoned = req.headers["x-test-client"] === "closed";
      if (abandoned) {
        accepted.resolve();
        await new Promise<void>((ready) => res.once("close", ready));
      }
      try {
        await siteFile(
          req as Parameters<typeof siteFile>[0],
          res as Parameters<typeof siteFile>[1],
        );
        if (abandoned) closed.resolve();
      } catch (error) {
        closed.reject(error);
        res.destroy();
      }
    });
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = "http://127.0.0.1:" + address.port + key;
    try {
      const sample = await previousFetch(url, { headers: { range: "bytes=3-5" } });
      assert.equal(sample.status, 206);
      assert.equal(await sample.text(), "345");
      const client = get(url, { headers: { "x-test-client": "closed" } });
      client.on("error", () => {});
      await accepted.promise;
      client.destroy();
      await closed.promise;
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  await t.test("a progressing download can outlive its timeout and a stalled one stays unpublished", async () => {
    const { fetchResource, readText } = await import("../src/mirror/store");
    const server = createServer((req, res) => {
      res.setHeader("content-type", "application/octet-stream");
      res.write("a");
      if (req.url === "/stall.bin") return;
      let chunks = 0;
      const interval = setInterval(() => {
        res.write("b");
        if (++chunks === 8) res.end();
      }, 30);
      res.on("close", () => clearInterval(interval));
    });
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    globalThis.fetch = (input, init) =>
      previousFetch("http://127.0.0.1:" + address.port + new URL(String(input)).pathname, init);
    try {
      const complete = await fetchResource("/progress.bin", undefined, 120);
      assert.equal(await readText(complete), "abbbbbbbb");
      const previous = await archive("/stall.bin", Readable.from(["older"]), "application/octet-stream");
      await assert.rejects(fetchResource("/stall.bin", undefined, 120));
      assert.equal(lookup("/stall.bin")?.digest, previous.digest);
      globalThis.fetch = async () => new Response("short", { headers: { "content-length": "500" } });
      await assert.rejects(fetchResource("/truncated.bin"), /Incomplete source/);
      assert.equal(lookup("/truncated.bin"), undefined);
      assert.deepEqual(await readdir(path.join(directory, "tmp")), []);
    } finally {
      globalThis.fetch = loopback;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  await t.test("a large capture renews only its current queue lease and revision", async () => {
    const { queueRevision, renewCrawlLease } = await import("../src/mirror/db");
    const key = "/leased.bin";
    const first = Date.now() + 10_000;
    db().prepare("INSERT INTO queue(key,priority,available) VALUES(?,6,?)").run(key, first);
    const current = () => db().prepare("SELECT available FROM queue WHERE key=?").get(key)?.available;
    const renewed = renewCrawlLease(key, first);
    assert.ok(renewed > first);
    assert.equal(current(), renewed);
    renewCrawlLease(key, first);
    assert.equal(current(), renewed);
    queueRevision(key, "2", 6);
    db().prepare("UPDATE queue SET available=? WHERE key=?").run(first, key);
    renewCrawlLease(key, first, "1");
    assert.equal(current(), first);
    assert.ok(renewCrawlLease(key, first, "2") > first);
  });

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
    const legacy = "/search/old-results.aspx?q=LocalOnly";
    assert.equal((await request(legacy)).status, 503);
    const { requestSource } = await import("../src/mirror/store");
    await assert.rejects(requestSource(legacy), /local index/);
    await archive("/search/WebResource.axd?d=published", Readable.from(["cached"]), "text/plain");
    assert.equal(await (await request("/search/WebResource.axd?d=published")).text(), "cached");
    const key = "/content/1033/example/one.html";
    const translation = "/content/1031/example/one.html";
    db().prepare("INSERT INTO sitemap(key) VALUES(?)").run(translation);
    await archive(
      key,
      Readable.from(["<title>LocalOnly</title><p>First article</p>"]),
      "text/html",
    );
    assert.equal(
      db().prepare("SELECT priority FROM queue WHERE key=?").get(translation)?.priority,
      20,
    );
    const unpublished = "/content/1033/example/only-in-english.html";
    await archive(unpublished, Readable.from(["<title>English only</title>"]), "text/html");
    assert.equal(
      db()
        .prepare("SELECT key FROM queue WHERE key=?")
        .get("/content/1031/example/only-in-english.html"),
      undefined,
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

  await t.test(
    "a captured article menu serves the same folder offline by its exact node ID",
    async () => {
      const node = "9007199254740993123";
      const scroll = '<script type="text/javascript">anchorRefresh(\'a' + node + "');</script>";
      const style = 'style="color:#ef0000;font-weight:bold;"';
      const menuPath = "/english/menu/menu.php";
      const article = "/content/1033/example/examples.html";
      const base =
        '<html><body><a name="a' +
        node +
        '"></a><a ' +
        style +
        ' id="e' +
        node +
        '">Examples</a></body></html>';
      const selected = base.replace("</body>", scroll + "</body>");
      const sourceKey =
        menuPath + "?" + new URLSearchParams({ ancRel: "1", content: "../.." + article, id: "" });
      const capture = (key: string, text: string, status = 200) =>
        archive(key, Readable.from([text]), "text/html", status);
      await capture(article, "<title>Examples</title>");
      await capture(sourceKey, selected);
      const deSource = sourceKey.replace("english", "german").replace("1033", "1031");
      await capture(deSource, selected.replace("Examples", "Beispiele"));
      // An older installation already has the source bytes but no index rows.
      db().exec("DELETE FROM menu_sources; DELETE FROM settings WHERE key='menu-sources-v2'");
      const offline = { headers: { "x-infosys-offline": "1" } };
      const canonical = menuPath + "?id=" + node;
      for (const [flags, expected] of [
        ["", base],
        ["&ancRel=1", selected],
        ["&noHl=1", base.replace(style, "")],
        ["&noHl=1&ancRel=1", selected.replace(style, "")],
      ]) {
        const response = await request(canonical + flags, offline);
        assert.equal(response.status, 200);
        assert.equal(await response.text(), expected);
      }
      assert.equal(
        await (await request(canonical.replace("english", "german"), offline)).text(),
        base.replace("Examples", "Beispiele"),
      );
      const asClicked = menuPath + "?ancRel=1&id=" + node + "&noHl=1";
      assert.equal(await (await request(asClicked)).text(), selected.replace(style, ""));
      assert.equal(lookup(asClicked), undefined);
      assert.ok(db().prepare("SELECT 1 FROM queue WHERE key=?").get(asClicked));
      const template =
        '<frameset><frame name="frame_left" src="/english/menu/menu.php"><frame name="main" src="/intro"></frameset>';
      await archive(
        "/english.php",
        Readable.from(["\uFEFF" + template]),
        "text/html; charset=UTF-8",
      );
      const wrapper = "/english.php?" + new URLSearchParams({ content: ".." + article, id: node });
      const wrapperResponse = await request(wrapper);
      const expectedWrapper = template
        .replace('menu.php"', "menu.php?content=.." + article + "&id=" + node + '"')
        .replace("/intro", ".." + article);
      assert.equal(wrapperResponse.headers.get("content-type"), "text/html; charset=UTF-8");
      assert.deepEqual(
        Buffer.from(await wrapperResponse.arrayBuffer()),
        Buffer.from("\uFEFF" + expectedWrapper),
      );
      const script = "/includes/example-bom.js";
      await archive(
        script,
        Readable.from(["\uFEFFconst root='https://infosys.beckhoff.com/';"]),
        "application/javascript",
      );
      const localized = await request(script, offline);
      assert.deepEqual(
        Buffer.from(await localized.arrayBuffer()),
        Buffer.from("\uFEFFconst root='" + local + "/';"),
      );
      // Losing the selected source must not borrow a same-numbered node in another language.
      await capture(sourceKey, "<title>Gone</title>", 410);
      assert.equal((await request(canonical, offline)).status, 503);
      await capture(sourceKey, selected);
      // Exact publisher responses win, including a real error for a particular variant.
      await capture(canonical, base.replace("Examples", "Published folder"));
      assert.equal(
        await (await request(asClicked, offline)).text(),
        selected.replace(style, "").replace("Examples", "Published folder"),
      );
      await capture(asClicked, "<title>Removed</title>", 404);
      assert.equal((await request(asClicked, offline)).status, 404);
    },
  );

  await t.test("capture each published location of an article and open its own tree", async () => {
    const { navigation } = await import("../src/mirror/navigation");
    const { articleMenuKey, indexCapturedMenus } = await import("../src/mirror/menu");
    const { readText } = await import("../src/mirror/store");
    const menu = "/english/menu/menu.php";
    const article = "/content/1033/example/reused.html";
    const primary = "9100000000000000101";
    const early = "9100000000000000102";
    const late = "9100000000000000103";
    const unrelated = "9100000000000000104";
    const nodeKey = (id: string) => menu + "?id=" + id;
    const link = (id: string, selected = false) =>
      '<a name="a' +
      id +
      '"></a><a href="' +
      article +
      "?id=" +
      id +
      '" target="main" ' +
      (selected ? 'style="color:#ef0000;font-weight:bold;" ' : "") +
      'id="e' +
      id +
      '">Chapter</a>';
    const scroll = (id: string) =>
      '<script type="text/javascript">anchorRefresh(\'a' + id + "');</script>";
    const markup = (links: string) => "<html><body>" + links + "</body></html>";
    const capture = (key: string, text: string) =>
      archive(key, Readable.from([text]), "text/html; charset=UTF-8");
    const revision = "0000000000000010";
    await capture(article, "<title>Reused</title>");
    await capture(
      nodeKey("71"),
      markup(link(early) + link(unrelated).replace("e" + unrelated, "e0")),
    );
    const priority = (id: string) =>
      db().prepare("SELECT priority FROM queue WHERE key=?").get(nodeKey(id))?.priority;
    assert.equal(priority(early), undefined);
    const articleMenu = articleMenuKey(menu, article);
    const original = markup(link(primary, true) + scroll(primary));
    await capture(articleMenu, original);
    assert.equal(priority(early), 6);
    await capture(nodeKey("72"), markup(link(late)));
    assert.equal(priority(late), 6);
    assert.equal(priority(primary), undefined);
    assert.equal(priority(unrelated), undefined);
    const sql = db();
    sql.exec("DELETE FROM menu_occurrences; DELETE FROM settings WHERE key='menu-sources-v2'");
    sql.prepare("DELETE FROM queue WHERE key IN (?,?)").run(nodeKey(early), nodeKey(late));
    await indexCapturedMenus(readText);
    assert.equal(priority(early), 6);
    assert.equal(priority(late), 6);

    const branch = markup(link(early, true));
    await capture(nodeKey(early), branch);
    for (const [prefix, flag, expected] of [
      ["..", "", branch],
      ["../..", "&ancRel=1", markup(link(early, true) + scroll(early))],
    ]) {
      const path = menu + "?content=" + prefix + article + "&id=" + early + flag;
      const response = await request(path);
      assert.equal(response.status, 200);
      assert.equal(await response.text(), expected);
    }
    // Unknown document/ID combinations still require the publisher's response.
    const mismatch = new URL(menu + "?content=../content/1033/other.html&id=" + early, local);
    assert.equal(await navigation(mismatch, false), undefined);
    const { queueRevision } = await import("../src/mirror/db");
    queueRevision(articleMenu, revision, 6);
    await archive(articleMenu, Readable.from([original]), "text/html", 200, null, revision);
    assert.equal(
      sql.prepare("SELECT version FROM revalidations WHERE key=?").get(nodeKey(early))?.version,
      revision,
    );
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

  await t.test(
    "published file links open locally with the original bytes and anchors",
    async () => {
      const { revisitAttachmentLinks } = await import("../scripts/attachments");
      const { asSource, downloadMount, downloadSource, keyFor, siteUrl } =
        await import("../src/mirror/urls");
      const { getResource } = await import("../src/mirror/store");
      const { parseSitemap } = await import("../src/mirror/sitemap");
      const article = "/content/1033/files/instructions.html";
      const path = "/download/Document/Ex notes (EN).pdf";
      const query = "?b=a%2Bb&a=1";
      const file = downloadSource + path + query + "#page=3";
      const key = downloadMount + new URL(file).pathname + query;
      const directory = downloadSource + "/download/Software/";
      const unrelated = "https://www.beckhoff.com/en-en/products/";
      const alias = "https://infosys.beckhoff.de/content/1031/example/wiring.html#plan";
      const sample = "/content/1033/files/Samples/code.tpzip";
      const published = sample.toLowerCase();
      db().prepare("INSERT INTO sitemap(key) VALUES(?)").run(published);
      await archive(
        article,
        Readable.from([
          "<title>Files</title><p>" +
            file.replaceAll("&", "&amp;") +
            "</p>" +
            [file, directory, unrelated, alias, sample]
              .map((url) => '<a href="' + url.replaceAll("&", "&amp;") + '">Open</a>')
              .join(""),
        ]),
        "text/html",
      );
      const queue = db().prepare("SELECT priority FROM queue WHERE key=?");
      assert.equal(queue.get(key)?.priority, 6);
      assert.equal(queue.get(sample)?.priority, 6);
      assert.equal(queue.get(published)?.priority, 6);
      assert.equal(queue.get("/content/1031/example/wiring.html")?.priority, 30);
      const indexed = db().prepare("SELECT article_rowid FROM indexed_articles WHERE key=?");
      const originalRow = indexed.get(article)?.article_rowid;
      db().prepare("DELETE FROM queue WHERE key=?").run(key);
      await revisitAttachmentLinks();
      assert.equal(queue.get(key)?.priority, 6);
      assert.equal(indexed.get(article)?.article_rowid, originalRow);
      const $ = load(await (await request(article)).text());
      const links = $("a")
        .map((_, a) => $(a).attr("href"))
        .get();
      assert.equal(new URL(links[0]).href, local + key + "#page=3");
      assert.deepEqual(links.slice(1), [
        directory,
        unrelated,
        local + "/content/1031/example/wiring.html#plan",
        sample,
      ]);
      assert.equal($("p").text(), file);
      assert.equal(siteUrl(directory), undefined);
      assert.equal(siteUrl("https://download.beckhoff.com.evil.invalid" + path), undefined);
      assert.equal(siteUrl("https://download.beckhoff.com/private/file.pdf"), undefined);
      assert.equal(siteUrl("https://user@download.beckhoff.com" + path), undefined);
      assert.equal((await request(downloadMount + "/download/Software/")).status, 404);
      assert.throws(() =>
        parseSitemap(
          "/sitemap.xml",
          "<urlset><url><loc>" + downloadSource + "/download/a.pdf</loc></url></urlset>",
        ),
      );
      assert.equal(keyFor(asSource(key)), key);
      const bytes = Buffer.from("%PDF-1.7\nOriginal bytes\n%%EOF");
      const targets: string[] = [];
      globalThis.fetch = async (target) => {
        targets.push(String(target));
        return new Response(bytes, { headers: { "content-type": "application/pdf" } });
      };
      try {
        await getResource(key);
      } finally {
        globalThis.fetch = loopback;
      }
      assert.deepEqual(targets, [new URL(file).href.split("#")[0]]);
      const range = await request(key, {
        headers: { range: "bytes=0-4", "x-infosys-offline": "1" },
      });
      assert.equal(range.status, 206);
      assert.equal(await range.text(), "%PDF-");
      assert.equal(rendersAsPage(key, lookup(key)), false);
      assert.ok((await check(key)).passed);
      await archive(sample, Readable.from(["Linked spelling"]), "file/tpzip");
      await archive(published, Readable.from(["Sitemap spelling"]), "file/tpzip");
      assert.equal(await (await request(sample)).text(), "Linked spelling");
      assert.equal(await (await request(published)).text(), "Sitemap spelling");
      const xml = "<setting>https://infosys.beckhoff.com/content/1033/</setting>";
      const config = downloadMount + "/download/Configuration/setting.xml";
      await archive(config, Readable.from([xml]), "application/xml");
      assert.equal(await (await request(config)).text(), xml);
      assert.ok((await check(config)).passed);
    },
  );

  await t.test(
    "downloads declare full and partial byte lengths and resume the right file",
    async () => {
      const key = "/content/1033/example/drive.zip";
      const bytes = Buffer.from([0, 1, 2, 255, 252, 128, 12, 14]);
      const resource = await archive(key, Readable.from([bytes]), "application/zip");
      const etag = '"' + resource.digest + '"';
      const head = await request(key, { method: "HEAD" });
      assert.equal(head.headers.get("content-length"), String(bytes.length));
      assert.equal(head.body, null);
      for (const [range, start, end] of [
        ["bytes=1-3", 1, 3],
        ["bytes=-2", 6, 7],
        ["bytes=6-99", 6, 7],
      ] as const) {
        const part = await request(key, { headers: { range, "if-range": etag } });
        assert.equal(part.status, 206);
        assert.equal(part.headers.get("content-range"), `bytes ${start}-${end}/${bytes.length}`);
        assert.equal(part.headers.get("content-length"), String(end - start + 1));
        assert.deepEqual(Buffer.from(await part.arrayBuffer()), bytes.subarray(start, end + 1));
      }
      const stale = await request(key, {
        headers: { range: "bytes=1-3", "if-range": '"earlier"' },
      });
      assert.equal(stale.status, 200);
      assert.deepEqual(Buffer.from(await stale.arrayBuffer()), bytes);
      const invalid = await request(key, { headers: { range: "bytes=8-" } });
      assert.equal(invalid.status, 416);
      assert.equal(invalid.headers.get("content-range"), "bytes */8");
      assert.equal(invalid.headers.get("content-length"), "0");
      assert.equal((await request(key, { headers: { "if-none-match": etag } })).status, 304);
      assert.ok((await check(key)).passed);
      globalThis.fetch = async (input, init) => {
        const response = await loopback(input, init);
        response.headers.delete("content-length");
        return response;
      };
      try {
        assert.equal((await check(key)).passed, false);
      } finally {
        globalThis.fetch = loopback;
      }
    },
  );
  await t.test(
    "publish a complete sitemap revision and keep good captures until replacement",
    async () => {
      const { queueManualStartPages, refreshSitemaps } = await import("../scripts/sitemaps");
      const { getResource, readText } = await import("../src/mirror/store");
      const article = "/content/1033/revision/article.html";
      const cover = "/content/1031/revision/index.htm";
      const retired = "/content/1033/revision/retired.html";
      const uncaptured = "/content/1033/revision/supplement/index.html";
      const linked = "/content/1033/revision/linked.html";
      const added = "/content/1033/new-manual/index.html";
      const image = "/revision/picture.svg";
      const asset = "/revision/style.css";
      const icon = "/revision/icon.png";
      const source = "https://infosys.beckhoff.com";
      const snapshot =
        (entries: [string, string][], malformed = false) =>
        async (key: string) => {
          const link = (path: string) => "<sitemap><loc>" + source + path + "</loc></sitemap>";
          const files: Record<string, string> = {
            "/sitemap.xml":
              "<sitemapindex>" + link("/nested.xml") + link("/topics.xml") + "</sitemapindex>",
            "/nested.xml": "<sitemapindex>" + link("/topics.xml") + "</sitemapindex>",
            "/topics.xml":
              '<urlset xmlns:i="urn:images">' +
              entries
                .map(
                  ([path, date]) =>
                    "<url><lastmod>" +
                    date +
                    "</lastmod><i:image><i:loc>/elsewhere.png</i:loc></i:image><loc>" +
                    source +
                    path +
                    "</loc></url>",
                )
                .join("") +
              (malformed ? "" : "</urlset>"),
          };
          return new Response(files[key] ?? "missing", {
            status: key in files ? 200 : 404,
            headers: { "content-type": "application/xml" },
          });
        };
      const initial: [string, string][] = [
        [article, "2026-01-01"],
        [cover, "2026-01-01"],
        [retired, "2026-01-01"],
        [uncaptured, "2026-01-01"],
      ];
      const changed: [string, string][] = [
        [article, "2026-02-01"],
        [cover, "2026-01-01"],
        [added, "2026-02-01"],
        [linked, "2026-02-01"],
      ];
      const current: [string, string][] = [
        [article, "2026-03-01"],
        [cover, "2026-01-01"],
        [added, "2026-02-01"],
        [linked, "2026-02-01"],
      ];
      const sql = db();
      const pending = (key: string) =>
        sql.prepare("SELECT version FROM revalidations WHERE key=?").get(key)?.version;
      const priority = (key: string) =>
        sql.prepare("SELECT priority FROM queue WHERE key=?").get(key)?.priority;
      const capture = (
        key: string,
        text: string,
        type = "text/html",
        status = 200,
        version?: string,
      ) => archive(key, Readable.from([text]), type, status, null, version);
      await refreshSitemaps(snapshot(initial));
      assert.equal(priority(uncaptured), 50);
      assert.equal(priority(cover), 26);
      sql.prepare(
        "UPDATE queue SET priority=50,attempts=2,available=1,error='retry' WHERE key=?",
      ).run(cover);
      queueManualStartPages();
      assert.deepEqual(
        { ...sql.prepare("SELECT priority,attempts,available,error FROM queue WHERE key=?").get(cover) },
        { priority: 26, attempts: 2, available: 1, error: "retry" },
      );
      sql.prepare("UPDATE queue SET priority=6 WHERE key=?").run(cover);
      queueManualStartPages();
      assert.equal(priority(cover), 6);
      await capture(cover, "<title>Manual</title>");
      queueManualStartPages();
      assert.equal(priority(cover), undefined);
      sql.prepare(
        "INSERT INTO queue(key,priority,attempts,available,error) VALUES(?,6,2,1,'retry')",
      ).run(linked);
      const old = await capture(article, "<title>Before</title>");
      await capture(retired, "<title>Old page</title>");
      await capture(image, "<svg/>", "image/svg+xml");
      await capture(asset, "body{}", "text/css");
      const oldMap = lookup("/topics.xml")!.digest;
      await assert.rejects(refreshSitemaps(snapshot(changed, true)));
      await assert.rejects(
        refreshSitemaps(async (key) =>
          key === "/topics.xml" ? new Response(null, { status: 503 }) : snapshot(changed)(key),
        ),
      );
      assert.equal(lookup("/topics.xml")!.digest, oldMap);
      assert.deepEqual(
        sql
          .prepare("SELECT key FROM sitemap ORDER BY key")
          .all()
          .map((row) => row.key),
        [cover, article, retired, uncaptured],
      );
      assert.equal(pending(article), undefined);
      assert.deepEqual(await refreshSitemaps(snapshot(changed)), {
        maps: 3,
        urls: 4,
        added: 2,
        changed: 1,
        unlisted: 2,
      });
      const first = String(pending(article));
      assert.equal(pending(retired), first);
      assert.equal(priority(added), 24);
      assert.equal(priority(uncaptured), 24);
      const queuedLink = sql
        .prepare("SELECT priority,attempts,available,error FROM queue WHERE key=?")
        .get(linked);
      assert.deepEqual({ ...queuedLink }, { priority: 6, attempts: 2, available: 1, error: "retry" });
      assert.equal(lookup(article)?.digest, old.digest);
      globalThis.fetch = async () => new Response(null, { status: 503 });
      try {
        await assert.rejects(getResource(article, false, first));
      } finally {
        globalThis.fetch = loopback;
      }
      assert.equal(pending(article), first);
      assert.equal(lookup(article)?.digest, old.digest);

      await refreshSitemaps(snapshot(current));
      const latest = String(pending(article));
      assert.notEqual(latest, first);
      await capture(article, "<title>Obsolete</title>", "text/html", 200, first);
      assert.equal(lookup(article)?.digest, old.digest);
      const fresh =
        '<title>New revision</title><img src="' +
        image +
        '"><link rel="stylesheet" href="' +
        asset +
        '">';
      let finishOldRequest!: (response: Response) => void;
      globalThis.fetch = () =>
        new Promise<Response>((resolve) => {
          finishOldRequest = resolve;
        });
      const oldRequest = getResource(article, false, true);
      globalThis.fetch = async () =>
        new Response(fresh, { headers: { "content-type": "text/html" } });
      try {
        assert.equal(await readText(await getResource(article, false, latest)), fresh);
      } finally {
        finishOldRequest(
          new Response("<title>Old transfer</title>", { headers: { "content-type": "text/html" } }),
        );
        globalThis.fetch = loopback;
      }
      assert.equal(await readText(await oldRequest), fresh);
      assert.equal(pending(article), undefined);
      assert.equal(pending(image), latest);
      assert.equal(pending(asset), latest);
      await capture(asset, "body{background:url(" + icon + ")}", "text/css", 200, latest);
      assert.equal(pending(icon), latest);
      await capture(image, "<svg/>", "image/svg+xml", 200, latest);
      await capture(retired, "<title>Gone</title>", "text/html", 410, first);
      assert.equal(lookup(retired)?.status, 410);
      assert.equal(
        sql.prepare("SELECT key FROM indexed_articles WHERE key=?").get(retired),
        undefined,
      );

      // A slower concurrent manifest cannot replace one that finished in the meantime.
      let release!: () => void;
      const gate = new Promise<void>((done) => {
        release = done;
      });
      const slower = refreshSitemaps(async (key) => {
        await gate;
        return snapshot(initial)(key);
      });
      const stable = await refreshSitemaps(snapshot(current));
      release();
      assert.deepEqual(await slower, { superseded: true, maps: 3 });
      assert.deepEqual(stable, { maps: 3, urls: 4, added: 0, changed: 0, unlisted: 0 });
      assert.equal(pending(article), undefined);
      assert.equal(await readText(lookup(article)!), fresh);
    },
  );
  await t.test("RSS reader images, article links and enclosures are available offline", async () => {
    const { revisitPublishedNews } = await import("../scripts/feeds");
    const key = "/content/1033/rss/sample.xml";
    const base = "/content/1033/feed-example/";
    const xml = `<rss xmlns:content="urn:content"><channel xml:base="${base}">
      <image><url>logo.jpg</url></image>
      <item><link>article.html</link><enclosure url="file.zip"/>
        <description><![CDATA[<img src="pic.png" srcset="pic.png 1x, double.png 2x">
          <a href="/search/default.aspx?q=secret">search</a>
          <img src="https://elsewhere.example/outside.png">]]></description>
        <content:encoded xml:base="nested/">&lt;img src="extra.png"&gt;</content:encoded>
      </item></channel></rss>`;
    const expected = [
      "logo.jpg", "article.html", "file.zip", "pic.png", "double.png", "nested/extra.png",
    ];
    const keys = expected.map((file) => base + file);
    await archive(key, Readable.from([xml]), "application/xml");
    const sql = db();
    const priority = (k: string) =>
      sql.prepare("SELECT priority FROM queue WHERE key=?").get(k)?.priority;
    assert.deepEqual(keys.map(priority), [6, 18, 6, 1, 1, 1]);
    assert.equal(priority("/search/default.aspx?lg=en"), undefined);
    assert.equal(priority("/outside.png"), undefined);
    for (const k of keys) sql.prepare("DELETE FROM queue WHERE key=?").run(k);
    await revisitPublishedNews();
    assert.deepEqual(keys.map(priority), [6, 18, 6, 1, 1, 1]);
    const unfinished = await check(key);
    assert.equal(unfinished.passed, false);
    assert.deepEqual(new Set(unfinished.waitingFor), new Set(keys));
    for (const k of keys) await archive(k, Readable.from(["example"]), "application/octet-stream");
    const complete = await check(key);
    assert.ok(complete.passed);
    assert.deepEqual(new Set(Object.keys(complete.sources)), new Set([key, ...keys]));
  });

  await t.test("RSS readers receive the publisher's matching gzip or identity edition", async () => {
    const { getResource } = await import("../src/mirror/store");
    const key = "/content/1033/rss/editions.xml";
    const identity = key + "#identity";
    const xml = (label: string) => "<rss><channel><title>" + label + "</title></channel></rss>";
    const source = "https://infosys.beckhoff.com" + key;
    const fetched: string[] = [];
    globalThis.fetch = async (input, options) => {
      const req = new Request(input, options);
      if (new URL(req.url).origin === local) return loopback(req);
      assert.equal(req.url, source);
      const encoding = req.headers.get("accept-encoding")!;
      assert.ok(encoding === "gzip" || encoding === "identity");
      fetched.push(encoding);
      return new Response(xml(encoding), { headers: { "content-type": "application/xml" } });
    };
    try {
      await getResource(key);
      assert.equal(db().prepare("SELECT priority FROM queue WHERE key=?").get(identity)?.priority, 6);
      assert.equal((await request(key, { headers: { "x-infosys-offline": "1" } })).status, 503);
      await getResource(identity);
      assert.deepEqual(fetched, ["gzip", "identity"]);
      assert.notEqual(lookup(key)?.digest, lookup(identity)?.digest);
      for (const [encoding, edition] of [
        ["gzip, deflate, br, zstd", "gzip"],
        ["*", "gzip"],
        ["gzip;q=1", "gzip"],
        ["identity", "identity"],
        ["br", "identity"],
        ["", "identity"],
        ["*;q=1, gzip;q=0", "identity"],
      ]) {
        const reply = await request(key, {
          headers: { "accept-encoding": encoding, "x-infosys-offline": "1" },
        });
        assert.equal(reply.headers.get("vary"), "Accept-Encoding");
        assert.equal(await reply.text(), xml(edition));
      }
      for (const storedKey of [key, identity]) {
        const offline = await check(storedKey);
        assert.ok(offline.passed);
        assert.deepEqual(Object.keys(offline.sources), [storedKey]);
        assert.ok((await responsePair(storedKey, local, "live", false)).passed);
      }
    } finally {
      globalThis.fetch = loopback;
    }
  });

  await t.test("a published news page refreshes its feed even when its sitemap date stays the same", async () => {
    const { refreshSitemaps } = await import("../scripts/sitemaps");
    const { newsPages } = await import("../src/mirror/feeds");
    const [page, other] = newsPages;
    const feed = "/content/1031/rss/updates.xml";
    const body = '<link rel="alternate" type="application/rss+xml" href="./updates.xml">';
    const xml = '<rss><channel><item><description><![CDATA[<img src="new.png">]]></description></item></channel></rss>';
    const snapshot = () => Promise.resolve(new Response(
      "<urlset><url><loc>https://infosys.beckhoff.com" + page + "</loc><lastmod>2026-01-01</lastmod></url></urlset>",
      { headers: { "content-type": "application/xml" } },
    ));
    const version = (key: string) => db().prepare("SELECT version FROM revalidations WHERE key=?").get(key)?.version;
    await refreshSitemaps(snapshot);
    const first = String(version(page));
    assert.equal(version(other), undefined);
    await archive(page, Readable.from([body]), "text/html", 200, null, first);
    assert.equal(version(feed), first);
    await archive(feed, Readable.from([xml]), "application/xml", 200, null, first);
    assert.equal(version(feed + "#identity"), first);
    assert.equal(version("/content/1031/rss/new.png"), first);
    assert.equal(version(page), undefined);
    await assert.rejects(refreshSitemaps(async () => new Response("unavailable", { status: 503 })));
    assert.equal(version(page), undefined);
    const same = await refreshSitemaps(snapshot);
    assert.ok("changed" in same);
    assert.equal(same.changed, 0);
    assert.equal(version(page), undefined);
    db().prepare("UPDATE settings SET value='0' WHERE key='news-checked'").run();
    await refreshSitemaps(snapshot);
    assert.ok(version(page) && version(page) !== first);
  });
  assert.equal(outbound, 0);
});

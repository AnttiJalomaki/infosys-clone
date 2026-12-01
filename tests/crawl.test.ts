import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

test("paced transfers finish shared page files and make progress on the ordinary queue", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "infosys-paced-"));
  const preload = path.join(dir, "origin.mjs"),
    log = path.join(dir, "requests");
  // Run the real CLI against a fresh archive with a local, deterministic origin.
  const setup = [
    'import { appendFileSync } from "node:fs";',
    'import { Readable } from "node:stream";',
    "import { archive } from " +
      JSON.stringify(new URL("../src/mirror/store.ts", import.meta.url).href) +
      ";",
    "import { db, queueWriter } from " +
      JSON.stringify(new URL("../src/mirror/db.ts", import.meta.url).href) +
      ";",
    'await archive("/robots.txt", Readable.from(["User-agent: *\\nCrawl-delay: 1"]), "text/plain");',
    'queueWriter().run("/slow.bin",-1,"/slow.bin");',
    'for (const key of ["/first.bin","/second.bin"]) queueWriter().run(key,1,key);',
    'for (const [page,file] of [["one","single"],["two","shared"],["three","shared"]]) {',
    `  await archive("/content/1033/book/"+page+".html", Readable.from(['<img src="/'+file+'.png">']), "text/html");`,
    "}",
    'db().prepare("UPDATE queue SET priority=9 WHERE key IN (?,?)").run("/single.png","/shared.png");',
    "const note = event => appendFileSync(" +
      JSON.stringify(log) +
      ',JSON.stringify([event,Date.now()])+"\\n");',
    "globalThis.fetch = async target => {",
    "  const key = new URL(target).pathname;",
    '  if (key === "/slow.bin") db().prepare("UPDATE queue SET available=? WHERE priority=0").run(Date.now()+60000);',
    '  if (!["/slow.bin","/first.bin","/second.bin","/single.png","/shared.png"].includes(key)) throw new Error("Unexpected request "+key);',
    "  note(key);",
    '  if (key !== "/slow.bin") return new Response("file");',
    "  return new Response(new ReadableStream({ start(stream) {",
    "    stream.enqueue(new Uint8Array([1]));",
    '    setTimeout(() => { note("finished"); stream.close(); }, 2800);',
    '  }}), { headers: { "content-type": "application/octet-stream", "content-length":"1" } });',
    "};",
  ];
  try {
    await writeFile(preload, setup.join("\n"));
    await promisify(execFile)(
      process.execPath,
      ["--preload", preload, "scripts/mirror.ts", "crawl", "--limit", "4"],
      { env: { ...process.env, INFOSYS_DATA_DIR: dir }, timeout: 15000 },
    );
    const ticks = Object.fromEntries(
      (await readFile(log, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    );
    assert.ok(ticks["/shared.png"] - ticks["/slow.bin"] >= 980);
    assert.ok(ticks["/shared.png"] < ticks.finished);
    assert.deepEqual(
      Object.keys(ticks).filter((key) => key.startsWith("/")),
      ["/slow.bin", "/shared.png", "/first.bin", "/single.png"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("linked downloads use the download host's own request clock and backoff", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "infosys-download-clock-"));
  const preload = path.join(dir, "origin.mjs"),
    log = path.join(dir, "requests");
  const setup = `
    import { appendFileSync } from "node:fs";
    import { Readable } from "node:stream";
    import { archive } from ${JSON.stringify(new URL("../src/mirror/store.ts", import.meta.url).href)};
    import { queueWriter } from ${JSON.stringify(new URL("../src/mirror/db.ts", import.meta.url).href)};
    const backoff = process.env.TEST_DOWNLOAD_BACKOFF === "1";
    await archive("/robots.txt", Readable.from(["User-agent: *\\nCrawl-delay: " + (backoff ? 1 : 5)]), "text/plain");
    await archive("/_beckhoff-downloads/robots.txt", Readable.from(["User-agent: *\\nCrawl-delay: 1"]), "text/plain");
    queueWriter().run("/start.bin",-1,"/start.bin");
    if (backoff) queueWriter().run("/next.bin",-1,"/next.bin");
    await archive("/content/1033/files/page.html", Readable.from([
      '<a href="https://download.beckhoff.com/download/one.pdf">One</a>' +
      '<a href="https://download.beckhoff.com/download/two.pdf">Two</a>'
    ]), "text/html");
    globalThis.fetch = async (target) => {
      appendFileSync(${JSON.stringify(log)}, JSON.stringify([String(target),Date.now()])+"\\n");
      if (backoff && new URL(target).origin === "https://download.beckhoff.com") return new Response("busy", {status:429,headers:{"retry-after":"60"}});
      return new Response("public file", {headers:{"content-type":"application/octet-stream"}});
    };`;
  try {
    await writeFile(preload, setup);
    for (const backoff of [false, true]) {
      const data = path.join(dir, backoff ? "backoff" : "success");
      await writeFile(log, "");
      await promisify(execFile)(
        process.execPath,
        ["--preload", preload, "scripts/mirror.ts", "crawl", "--limit", "3"],
        {
          env: {
            ...process.env,
            INFOSYS_DATA_DIR: data,
            TEST_DOWNLOAD_BACKOFF: backoff ? "1" : "0",
          },
          timeout: 12_000,
        },
      );
      const events = (await readFile(log, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as [string, number]);
      assert.deepEqual(
        events.map(([url]) => url),
        [
          "https://infosys.beckhoff.com/start.bin",
          "https://download.beckhoff.com/download/one.pdf",
          backoff
            ? "https://infosys.beckhoff.com/next.bin"
            : "https://download.beckhoff.com/download/two.pdf",
        ],
      );
      assert.ok(events[1][1] - events[0][1] < 4_000);
      if (backoff) {
        const sql = new DatabaseSync(path.join(data, "mirror.sqlite"), { readOnly: true });
        try {
          assert.ok(
            Number(
              sql.prepare("SELECT value FROM settings WHERE key='download-backoff'").get()?.value,
            ) >=
              events[1][1] + 59_000,
          );
          assert.equal(
            sql.prepare("SELECT value FROM settings WHERE key='crawl-backoff'").get(),
            undefined,
          );
        } finally {
          sql.close();
        }
      } else assert.ok(events[2][1] - events[1][1] >= 980);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

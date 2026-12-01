import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { articleKey, fromWarc, fromWayback, sha1Base32 } from "../scripts/snapshot-records";

test("public captures retain the original article bytes and publication date", () => {
  const body = Buffer.from("\ufeff<html>Überprüfung</html>\r\n");
  const wire = gzipSync(body);
  const url = "https://infosys.beckhoff.com/content/1031/book/a.html?id=9007199254740993123";
  const at = "2026-07-14T12:00:00Z",
    modified = "Wed, 03 Jun 2026 21:19:24 GMT";
  const record = { url, timestamp: "20260714120000", digest: sha1Base32(body) };
  assert.equal(sha1Base32(Buffer.from("abc")), "VGMT4NSHA2AWVOR6EVYXQUGCNSONBWE5");
  assert.equal(articleKey(record), "/content/1031/book/a.html");
  assert.equal(articleKey({ ...record, url: url + "&revision=other" }), undefined);
  assert.equal(articleKey({ ...record, url: url.replace("infosys.", "outside.") }), undefined);
  const headers = new Headers({
    "content-type": "text/html",
    "content-encoding": "gzip",
    "memento-datetime": new Date(at).toUTCString(),
    "x-archive-orig-last-modified": modified,
  });
  for (const digest of [sha1Base32(wire), sha1Base32(body)]) {
    const result = fromWayback({ ...record, digest }, "archive", "2026-06-03", headers, wire);
    assert.deepEqual(result.bytes, body);
    assert.equal(result.snapshot.sourceUrl, url);
  }
  assert.throws(
    () => fromWayback(record, "archive", "2026-06-04", headers, wire),
    /Publication date/,
  );
  assert.throws(
    () => fromWayback(record, "archive", "2026-06-03", headers, gzipSync("another page")),
    /digest/,
  );
  const http = Buffer.concat([
    Buffer.from(
      "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nLast-Modified: " +
        modified +
        "\r\nContent-Length: " +
        body.length +
        "\r\n\r\n",
    ),
    body,
  ]);
  function warc(extra = "") {
    return gzipSync(
      Buffer.concat([
        Buffer.from(
          "WARC/1.0\r\nWARC-Type: response\r\nWARC-Target-URI: " +
            url +
            "\r\nWARC-Date: " +
            at +
            "\r\nContent-Length: " +
            http.length +
            "\r\nWARC-Payload-Digest: sha1:" +
            record.digest +
            "\r\nWARC-Block-Digest: sha1:" +
            sha1Base32(http) +
            extra +
            "\r\n\r\n",
        ),
        http,
        Buffer.from("\r\n\r\n"),
      ]),
    );
  }
  assert.deepEqual(fromWarc(record, "archive", "2026-06-03", warc()).bytes, body);
  assert.throws(
    () => fromWarc(record, "archive", "2026-06-03", warc("\r\nWARC-Truncated: length")),
    /incomplete/,
  );
  assert.throws(
    () => fromWarc({ ...record, url: url + "1" }, "archive", "2026-06-03", warc()),
    /Wrong/,
  );
  assert.throws(
    () => fromWarc({ ...record, digest: sha1Base32(wire) }, "archive", "2026-06-03", warc()),
    /digest/,
  );
});

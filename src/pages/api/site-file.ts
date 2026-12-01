import { pipeline } from "node:stream/promises";
import type { NextApiRequest, NextApiResponse } from "next";
import { serve } from "../../mirror/response";

export const config = { api: { bodyParser: false, responseLimit: false } };

// App Router strips Content-Length from forwarded responses. This route
// streams locally measured files with their size, including partial downloads.
export default async function siteFile(req: NextApiRequest, res: NextApiResponse) {
  if (!req.url || req.url.split("?")[0] === "/api/site-file") return res.status(404).end();
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("Allow", "GET, HEAD");
    return res.status(405).end();
  }
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers.set(name, value);
    else if (value) for (const item of value) headers.append(name, item);
  }
  // req.url retains the original encoded path and query through the rewrite.
  const response = await serve(
    new Request("http://127.0.0.1" + req.url, { method: req.method, headers }),
  );
  if (res.destroyed) {
    await response.body?.cancel();
    return;
  }
  response.headers.forEach((value, name) => res.setHeader(name, value));
  const cache = response.headers.get("cache-control");
  res.setHeader("Cache-Control", cache ? cache + ", no-transform" : "no-transform");
  res.statusCode = response.status;
  if (req.method === "HEAD" || !response.body) return res.end();
  try {
    await pipeline(response.body, res);
  } catch (error) {
    // Seeking a video or cancelling a download closes the current byte range.
    if (
      res.destroyed &&
      error instanceof Error &&
      (error.name === "AbortError" ||
        ("code" in error &&
          ["ERR_STREAM_PREMATURE_CLOSE", "ECONNRESET"].includes(String(error.code))))
    )
      return;
    throw error;
  }
}

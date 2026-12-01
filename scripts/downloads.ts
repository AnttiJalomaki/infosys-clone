import { createHash } from "node:crypto";
import { getResource } from "../src/mirror/store";
import { lookup } from "../src/mirror/db";
import { asSource } from "../src/mirror/urls";
import { signature } from "./reference";

export const isAttachment = (key: string) =>
  /\.(?:zip|exe|pdf|tszip|tpzip|tnzip|mp4|xlsx)$/i.test(asSource(key).pathname);

async function measure(response: Response) {
  if (!response.ok || !response.body) throw new Error("Download returned HTTP " + response.status);
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    hash.update(chunk);
    size += chunk.length;
  }
  return {
    digest: hash.digest("hex"),
    size,
    type: response.headers.get("content-type")?.split(";")[0],
  };
}
export async function attachmentPair(key: string, local: string, reference: string, warm: boolean) {
  const resource = warm ? await getResource(key) : lookup(key);
  if (!resource) return { key, passed: false, waitingFor: [key] };
  const expected =
    reference === "live"
      ? await measure(await fetch(asSource(key), { signal: AbortSignal.timeout(180000) }))
      : resource;
  const localFile = await measure(
    await fetch(local + key, {
      headers: { "x-infosys-offline": "1" },
      signal: AbortSignal.timeout(180000),
    }),
  );
  const sources = reference === "archive" ? { [key]: signature(resource) } : {};
  return {
    key,
    kind: "download",
    sources,
    bytes: localFile.size,
    sha256: localFile.digest,
    passed:
      localFile.size === expected.size &&
      localFile.digest === expected.digest &&
      localFile.type === expected.type?.split(";")[0],
  };
}

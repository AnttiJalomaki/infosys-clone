import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import path from "node:path";
import { dataDir } from "../src/mirror/db";
import { maxRecord } from "./snapshot-records";

const origin = "https://github.com/pirminbleiker/beckhoff-infosys-viewer";
const edition = "bcff3c9ba537b366701e143f2dd139483edd489a";
const directory = path.join(dataDir, "public-indexes", "help-export.git");

function git(args: string[], input?: string) {
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile("git", args, {
      encoding: "buffer", maxBuffer: maxRecord, timeout: 180_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin?.on("error", () => { /* execFile reports the process failure */ });
    child.stdin?.end(input);
  });
}

async function openRepository() {
  try {
    await access(path.join(directory, "HEAD"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await mkdir(path.dirname(directory), { recursive: true });
    const temp = await mkdtemp(directory + "-");
    try {
      await git(["init", "--bare", temp]);
      const local = ["--git-dir=" + temp];
      await git([...local, "remote", "add", "origin", origin + ".git"]);
      await git([...local, "config", "remote.origin.promisor", "true"]);
      await git([...local, "config", "remote.origin.partialclonefilter", "blob:none"]);
      await git([...local, "fetch", "--depth=1", "--filter=blob:none", "origin", edition]);
      await git([...local, "update-ref", "refs/heads/export", edition]);
      try {
        await rename(temp, directory);
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY"].includes(String((error as NodeJS.ErrnoException).code)))
          throw error;
      }
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
}

export async function exportImages(keys: string[]) {
  await openRepository();
  const local = ["--git-dir=" + directory];
  const wanted = new Set(keys.map((key) => key.toLowerCase()));
  const tree = await git([...local, "ls-tree", "-rz", edition]);
  const files = new Map<string, { oid: string; url: string } | null>();
  for (const entry of tree.toString().split("\0")) {
    const match = /^100644 blob ([0-9a-f]{40})\t(([a-zA-Z0-9_-]+)\/(103[13])\/(.+))$/.exec(entry);
    if (!match) continue;
    const [, oid, file, book, language, name] = match;
    const key = ("/content/" + language + "/" + book + "/" + name).toLowerCase();
    if (!wanted.has(key)) continue;
    // The exported edition uses lowercase paths. Never choose between ambiguous spellings.
    files.set(key, files.has(key) ? null : {
      oid, url: origin + "/blob/" + edition + "/" + file.split("/").map(encodeURIComponent).join("/"),
    });
  }
  const oids = new Set([...files.values()].flatMap((f) => f ? [f.oid] : []));
  if (oids.size) {
    const check = await git(["--no-lazy-fetch", ...local, "cat-file", "--batch-check=%(objectname) %(objecttype)"],
      [...oids].join("\n") + "\n");
    const missing = check.toString().split("\n").filter((line) => line.endsWith(" missing"))
      .map((line) => line.split(" ", 1)[0]);
    for (let i = 0; i < missing.length; i += 512) {
      await git([...local, "-c", "fetch.negotiationAlgorithm=noop", "fetch", "--no-tags",
        "--no-write-fetch-head", "--recurse-submodules=no", "--filter=blob:none", "--stdin", "origin"],
        missing.slice(i, i + 512).join("\n") + "\n");
    }
  }
  return async (key: string) => {
    const file = files.get(key.toLowerCase());
    if (!file) return;
    return { bytes: await git(["--no-lazy-fetch", ...local, "cat-file", "blob", file.oid]), url: file.url };
  };
}

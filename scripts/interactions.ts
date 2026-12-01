import { strict as assert } from "node:assert";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium, type Browser, type Page } from "playwright-core";
import { db, lookup } from "../src/mirror/db";
import { source } from "../src/mirror/urls";
import { screenshot } from "./pixels";

const local = new URL(process.env.INFOSYS_LOCAL_URL || "http://127.0.0.1:3080").origin;
const warm = process.argv.includes("--warm");
const directory = "reports/interactions";
await mkdir(directory, { recursive: true });

function frame(page: Page, name: string) {
  const match = page.frame({ name });
  if (!match) throw new Error("Missing frame " + name);
  return match;
}
async function state(page: Page) {
  await page.waitForLoadState("networkidle");
  const article = frame(page, "main"),
    menu = frame(page, "frame_left");
  return {
    article: new URL(article.url()).pathname,
    title: await article.title(),
    menu: await menu.locator("a.baum").allTextContents(),
  };
}

async function exercise(browser: Browser, origin: string, offline: boolean) {
  const ctx = await browser.newContext({
    viewport: { width: 1366, height: 900 },
    locale: "en-US",
    deviceScaleFactor: 1,
    serviceWorkers: "block",
  });
  if (offline)
    await ctx.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin
        ? route.continue({ headers: { ...route.request().headers(), "x-infosys-offline": "1" } })
        : route.abort("internetdisconnected"),
    );
  const page = await ctx.newPage();
  const states: Record<string, unknown> = {},
    pictures: Record<string, Buffer> = {};
  try {
    await page.goto(origin + "/", { waitUntil: "networkidle" });
    const menu = frame(page, "frame_left");
    const computers = menu.getByRole("link", { name: "Industrial PC", exact: true });
    const toggle = computers.locator("xpath=../preceding-sibling::a[1]");
    await toggle.click();
    await menu.getByRole("link", { name: "Panel PCs", exact: true }).waitFor();
    states.expanded = await state(page);
    await menu.getByRole("link", { name: "Panel PCs", exact: true }).click();
    await frame(page, "main").waitForFunction(() => document.title === "Panel PCs");
    states.selected = await state(page);

    await frame(page, "frame_top_right").locator("select").selectOption("/index.htm");
    await page.waitForURL(/index\.php|index\.htm|\/1031\//);
    await page.waitForLoadState("networkidle");
    states.german = await state(page);
    assert.ok(new URL(frame(page, "main").url()).pathname.startsWith("/content/1031/"));

    await frame(page, "frame_top_right").locator("select").selectOption("/index_en.htm");
    await page.waitForURL(/english\.php|index_en\.htm|\/1033\//);
    await page.waitForLoadState("networkidle");
    await frame(page, "frame_top_right").locator('a[href*="/search/default.aspx"]').click();
    const search = frame(page, "main");
    const field = search.locator("#solr_contentText");
    await field.waitFor();
    states.searchForm = {
      title: await search.title(),
      label: await search.locator('label[for="solr_contentText"]').innerText(),
    };
    if (origin === source) return { states, pictures };
    await field.fill("Twin");
    const suggestion = search.locator(".ui-autocomplete li").filter({ hasText: /^TwinCAT$/i });
    await suggestion.first().click();
    await search.locator(".search-list-item-headline").first().waitFor();
    for (const n of [1, 2]) {
      if (n === 2) {
        const firstLink = await search
          .locator(".search-list-item-anchor")
          .first()
          .getAttribute("href");
        await search
          .locator(".search-list-pagination-link")
          .getByText("2", { exact: true })
          .click();
        await search.waitForFunction(
          (t) => document.querySelector(".search-list-item-anchor")?.getAttribute("href") !== t,
          firstLink,
        );
        await search.locator(".search-list-item-headline").first().waitFor();
      }
      await page.waitForLoadState("networkidle");
      await page.mouse.move(0, 0);
      const paths = await search
        .locator(".search-list-item-anchor")
        .evaluateAll((els) => els.map((el) => new URL((el as HTMLAnchorElement).href).pathname));
      assert.ok(
        paths.length && paths.every((key) => lookup(key)?.status === 200),
        "Every result is an archived document",
      );
      const total = (await search.locator(".search-list-header").innerText()).match(/\d+/)?.[0];
      const expected = db()
        .prepare(
          "SELECT count(*) n FROM articles WHERE articles MATCH ? AND key LIKE '/content/1033/%'",
        )
        .get('"TwinCAT"*')?.n;
      assert.equal(Number(total), Number(expected), "The result count matches the local index");
      states["results" + n] = { paths, total };
      pictures["search-page-" + n] = await screenshot(page);
    }
    await search.locator(".search-list-item-anchor").first().click();
    await frame(page, "main").waitForURL(/\/content\/1033\//);
    states.articleFromSearch = await state(page);
    return { states, pictures };
  } finally {
    await ctx.close();
  }
}

const browser = await chromium.launch({
  channel: "chrome",
  headless: false,
  args: ["--disable-yuv-image-decoding"],
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
});
try {
  if (warm) await exercise(browser, local, false);
  const ref = await exercise(browser, source, false);
  const clone = await exercise(browser, local, true);
  for (const key of Object.keys(ref.states))
    assert.deepEqual(clone.states[key], ref.states[key], key);
  for (const [name, bytes] of Object.entries(clone.pictures))
    await writeFile(directory + "/" + name + "-local.png", bytes);
  console.log("Matched the source navigation:", Object.keys(ref.states).join(", "));
  console.log("Offline local-index search:", clone.states.results1, clone.states.results2);
} finally {
  await browser.close();
}

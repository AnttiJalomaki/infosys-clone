import type { BrowserContext, Page } from "playwright-core";

type Step = { url: string; status: number };

// Some published error documents immediately navigate back to the same 404.
// Bound the observation, then close the tab before it can keep reloading.
export async function observeErrorNavigation(
  context: BrowserContext,
  address: string,
  trace?: (page: Page) => Map<string, string>,
) {
  const page = await context.newPage();
  const origin = new URL(address).origin;
  const steps: Step[] = [];
  const scripts = new Set<string>();
  const { promise, resolve } = Promise.withResolvers<"repeated" | "limit">();
  let stopped = false;
  page.on("response", (response) => {
    const request = response.request();
    if (stopped || request.frame() !== page.mainFrame()) return;
    const target = new URL(response.url());
    const url = target.origin === origin ? target.pathname + target.search : target.href;
    if (request.resourceType() === "script") scripts.add(url);
    if (!request.isNavigationRequest()) return;
    const status = response.status();
    steps.push({ url, status });
    const recent = steps.slice(-3);
    if (
      (status === 404 || status === 410) &&
      recent.length === 3 &&
      recent.every((step) => step.url === url && step.status === status)
    ) {
      stopped = true;
      resolve("repeated");
    } else if (steps.length === 8) {
      stopped = true;
      resolve("limit");
    }
  });
  async function settled() {
    try {
      await page.goto(address, { waitUntil: "commit", timeout: 45_000 });
    } catch (error) {
      if (!String(error).includes("ERR_ABORTED")) throw error;
    }
    await page.waitForLoadState("networkidle", { timeout: 45_000 });
    return "settled" as const;
  }
  try {
    const outcome = await Promise.race([settled(), promise]);
    stopped = true;
    return {
      outcome,
      steps,
      scripts: [...scripts].sort(),
      sources: Object.fromEntries(trace?.(page) ?? []),
    };
  } finally {
    await page.close();
  }
}

// Only used after a matching sequence of repeated errors was observed with
// scripts enabled. Inspect the error markup without executing its redirect.
export async function loadErrorMarkup(page: Page, address: string) {
  const session = await page.context().newCDPSession(page);
  try {
    await session.send("Emulation.setScriptExecutionDisabled", { value: true });
    await page.goto(address, { waitUntil: "networkidle", timeout: 45_000 });
    await session.send("Emulation.setScriptExecutionDisabled", { value: false });
  } finally {
    await session.detach();
  }
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

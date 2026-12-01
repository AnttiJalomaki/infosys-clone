import { PNG } from "pngjs";
import type { Page } from "playwright-core";

export function compare(left: Buffer, right: Buffer) {
  if (left.equals(right)) return { pixels: 0 };
  const a = PNG.sync.read(left),
    b = PNG.sync.read(right);
  if (a.width !== b.width || a.height !== b.height) throw new Error("Screenshot dimensions differ");
  const diff = new PNG({ width: a.width, height: a.height });
  let pixels = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    const same = a.data.readUInt32LE(i) === b.data.readUInt32LE(i);
    if (!same) pixels++;
    diff.data[i] = same ? a.data[i] * 0.35 : 255;
    diff.data[i + 1] = same ? a.data[i + 1] * 0.35 : 0;
    diff.data[i + 2] = same ? a.data[i + 2] * 0.35 : 120;
    diff.data[i + 3] = 255;
  }
  return { pixels, diff: pixels ? PNG.sync.write(diff) : undefined };
}

export async function screenshot(page: Page) {
  // Native select arrows have different antialiasing in inactive windows.
  await page.bringToFront();
  // Switching tabs can leave different links underlined in otherwise identical menus.
  await page.mouse.move(0, 0);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  const take = () => page.screenshot({ animations: "disabled", caret: "hide" });
  let png = await take();
  // Some compositors return a black surface just after a window switch.
  // Inspect each capture independently before it enters the comparison.
  for (let i = 0; i < 3; i++) {
    const bytes = PNG.sync.read(png).data;
    if (bytes.some((v, j) => j % 4 !== 3 && v !== 0)) return png;
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    png = await take();
  }
  throw new Error("Chrome returned a black screenshot");
}

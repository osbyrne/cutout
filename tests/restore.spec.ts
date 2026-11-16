import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

async function imagePixels(page: Page, url: string) {
  return page.evaluate(async (url) => {
    const bitmap = await createImageBitmap(await (await fetch(url)).blob());
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Missing image context");
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const at = (x: number, y: number) =>
      Array.from(
        pixels.slice(
          (y * canvas.width + x) * 4,
          (y * canvas.width + x) * 4 + 4,
        ),
      );
    return {
      width: canvas.width,
      height: canvas.height,
      first: at(80, 80),
      second: at(720, 80),
    };
  }, url);
}

async function brushPoint(page: Page, x: number, y: number) {
  const surface = page.getByRole("img", { name: "Image restoration canvas" });
  await surface.scrollIntoViewIfNeeded();
  return surface.evaluate(
    (canvas, point) => {
      if (!(canvas instanceof HTMLCanvasElement))
        throw new Error("Missing editor");
      const bounds = canvas.getBoundingClientRect();
      const scale = Math.min(
        bounds.width / canvas.width,
        bounds.height / canvas.height,
      );
      return {
        x:
          bounds.left +
          (bounds.width - canvas.width * scale) / 2 +
          point.x * scale,
        y:
          bounds.top +
          (bounds.height - canvas.height * scale) / 2 +
          point.y * scale,
        scale,
      };
    },
    { x, y },
  );
}

test("restores original pixels, exports edits offline, undoes strokes, and resets", async ({
  page,
  context,
}, info) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  await page.getByRole("button", { name: "Try sample" }).click();
  const output = page.getByRole("img", {
    name: "Your image with its background removed",
    exact: true,
  });
  await expect(output).toBeVisible({ timeout: 140_000 });
  const baselineUrl = await output.getAttribute("src");
  if (!baselineUrl) throw new Error("Missing result URL");
  const baseline = await imagePixels(page, baselineUrl);
  const original = await imagePixels(page, "/samples/dog.jpg");
  expect(baseline.first[3]).toBeLessThan(5);
  expect(baseline.second[3]).toBeLessThan(5);

  await context.setOffline(true);
  const restore = page.getByRole("button", { name: "Restore", exact: true });
  await expect(restore).toBeEnabled();
  await restore.click();
  await expect(restore).toHaveAttribute("aria-pressed", "true");
  const size = page.getByRole("slider", { name: "Brush size" });
  await size.focus();
  await size.press("Home");
  for (let step = 0; step < 12; step++) await size.press("ArrowRight");
  await expect(size).toHaveValue("16");
  const first = await brushPoint(page, 80, 80);

  // The stage contains letterboxing; clicking there must not create a stroke.
  const surface = page.getByRole("img", { name: "Image restoration canvas" });
  const bounds = await surface.boundingBox();
  if (!bounds) throw new Error("Missing editor bounds");
  await page.mouse.click(bounds.x + 5, bounds.y + 5);
  await expect(
    page.getByRole("button", { name: "Undo", exact: true }),
  ).toBeDisabled();

  await page.mouse.move(first.x, first.y);
  await page.mouse.down();
  await expect(
    page.getByRole("button", { name: "Copy image", exact: true }),
  ).toBeDisabled();
  await expect(page.getByText("Download PNG", { exact: true })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await page.mouse.move(first.x + 20, first.y + 10, { steps: 5 });
  await page.mouse.up();
  const download = page.getByRole("link", { name: "Download PNG" });
  await expect(download).not.toHaveAttribute("href", baselineUrl);
  await expect(download).toHaveAttribute("href", /^blob:/);
  const firstUrl = await download.getAttribute("href");
  if (!firstUrl) throw new Error("Missing edited URL");
  const edited = await imagePixels(page, firstUrl);
  expect(edited).toEqual({
    width: 800,
    height: 1000,
    first: original.first,
    second: baseline.second,
  });

  const changedOutsideBrush = await page.evaluate(
    async ({ before, after, radius, dx, dy }) => {
      const read = async (url: string) => {
        const bitmap = await createImageBitmap(await (await fetch(url)).blob());
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = canvas.getContext("2d");
        if (!context) throw new Error("Missing context");
        context.drawImage(bitmap, 0, 0);
        bitmap.close();
        return context.getImageData(0, 0, canvas.width, canvas.height).data;
      };
      const [a, b] = await Promise.all([read(before), read(after)]);
      let changed = 0;
      for (let y = 0; y < 1000; y++)
        for (let x = 0; x < 800; x++) {
          if (
            x >= 80 - radius &&
            x <= 80 + dx + radius &&
            y >= 80 - radius &&
            y <= 80 + dy + radius
          )
            continue;
          const offset = (y * 800 + x) * 4;
          for (let channel = 0; channel < 4; channel++)
            if (a[offset + channel] !== b[offset + channel]) {
              changed++;
              break;
            }
        }
      return changed;
    },
    {
      before: baselineUrl,
      after: firstUrl,
      radius: 8 / first.scale + 2,
      dx: 20 / first.scale,
      dy: 10 / first.scale,
    },
  );
  expect(changedOutsideBrush).toBe(0);

  // Preview-only layers must not affect either export path.
  await expect(
    page.getByRole("group", { name: "Preview background" }),
  ).toHaveCount(0);
  await page.getByLabel("Show original", { exact: true }).uncheck();
  const downloadEvent = page.waitForEvent("download");
  await download.click();
  const saved = await downloadEvent;
  const path = info.outputPath("restored.png");
  await saved.saveAs(path);
  expect(saved.suggestedFilename()).toBe("good-dog-cutout.png");
  const exportedHash = await page.evaluate(
    async (url) =>
      Array.from(
        new Uint8Array(
          await crypto.subtle.digest(
            "SHA-256",
            await (await fetch(url)).arrayBuffer(),
          ),
        ),
      )
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join(""),
    firstUrl,
  );
  expect(
    createHash("sha256")
      .update(await readFile(path))
      .digest("hex"),
  ).toBe(exportedHash);
  await page.getByRole("button", { name: "Copy image", exact: true }).click();
  await expect(page.getByRole("button", { name: "Copied!" })).toBeVisible();
  const copied = await page.evaluate(async () => {
    const item = (await navigator.clipboard.read())[0];
    if (!item) throw new Error("Missing copied image");
    const url = URL.createObjectURL(await item.getType("image/png"));
    return url;
  });
  expect(await imagePixels(page, copied)).toEqual(edited);
  await page.evaluate((url) => URL.revokeObjectURL(url), copied);

  await page.getByRole("button", { name: "Compare", exact: true }).click();
  await expect(surface).not.toBeVisible();
  await expect(output).toHaveAttribute("src", firstUrl);
  await restore.click();
  await expect(surface).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  const second = await brushPoint(page, 720, 80);
  const touch = await context.newCDPSession(page);
  await touch.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: second.x, y: second.y }],
  });
  await touch.send("Input.dispatchTouchEvent", {
    type: "touchCancel",
    touchPoints: [],
  });
  await expect(download).toHaveAttribute("href", firstUrl);
  await expect(
    page.getByRole("button", { name: "Undo", exact: true }),
  ).toBeEnabled();
  await touch.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: second.x, y: second.y }],
  });
  await touch.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  await touch.detach();
  await expect(download).not.toHaveAttribute("href", firstUrl);
  await expect(download).toHaveAttribute("href", /^blob:/);
  const secondUrl = await download.getAttribute("href");
  if (!secondUrl) throw new Error("Missing touch edit");
  expect(await imagePixels(page, secondUrl)).toEqual({
    ...edited,
    second: original.second,
  });
  await expect(
    page.getByRole("button", { name: "Copy image", exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth,
    ),
  ).toBe(false);
  const audit = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  expect(audit.violations.map((violation) => violation.id)).toEqual([]);
  await page.screenshot({
    path: info.outputPath("restore-mobile.png"),
    fullPage: true,
  });

  const undo = page.getByRole("button", { name: "Undo", exact: true });
  await undo.click();
  await expect(download).not.toHaveAttribute("href", secondUrl);
  await expect(download).toHaveAttribute("href", /^blob:/);
  const undoneUrl = await download.getAttribute("href");
  if (!undoneUrl) throw new Error("Missing undo result");
  expect(await imagePixels(page, undoneUrl)).toEqual(edited);
  await undo.click();
  await expect(download).toHaveAttribute("href", baselineUrl);
  await expect(undo).toBeDisabled();

  const canceled = await brushPoint(page, 80, 80);
  await page.mouse.move(canceled.x, canceled.y);
  await page.mouse.down();
  await page
    .getByRole("button", { name: "Clear image", exact: true })
    .evaluate((button) => {
      if (button instanceof HTMLButtonElement) button.click();
    });
  await page.mouse.up();
  await expect(restore).toHaveCount(0);
  await page.getByRole("button", { name: "Try sample" }).click();
  await expect(output).toBeVisible({ timeout: 140_000 });
  await expect(restore).toHaveAttribute("aria-pressed", "false");
  await restore.click();
  await expect(undo).toBeDisabled();
  expect(errors).toEqual([]);
});

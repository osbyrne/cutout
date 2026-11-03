import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";

test("removes a real background, exports PNG, copies it, compares, and works offline", async ({
  page,
  context,
}, info) => {
  const errors: string[] = [];
  const imageRequests: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (request.method() !== "GET") imageRequests.push(request.url());
    expect(
      new URL(request.url()).hostname === "127.0.0.1" ||
        new URL(request.url()).origin ===
          new URL(process.env.TEST_BASE_URL ?? "http://127.0.0.1:4173")
            .origin ||
        request.url().startsWith("blob:"),
    ).toBe(true);
  });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  await expect(
    page.getByRole("region", { name: "Background remover", exact: true }),
  ).toBeVisible();
  await page.screenshot({
    path: info.outputPath("desktop.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "Try sample" }).click();
  const output = page.getByRole("img", {
    name: "Your image with its background removed",
    exact: true,
  });
  await expect(output).toBeVisible({ timeout: 140_000 });
  await expect
    .poll(() =>
      page.evaluate(() => Boolean(navigator.serviceWorker.controller)),
    )
    .toBe(true);
  await expect(page.getByText("800 × 1000")).toBeVisible();

  const pixels = await output.evaluate(async (element) => {
    if (!(element instanceof HTMLImageElement))
      throw new Error("Missing output image");
    const blob = await (await fetch(element.src)).blob();
    const bitmap = await createImageBitmap(blob);
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Missing canvas context");
    ctx.drawImage(bitmap, 0, 0);
    const rgba = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
    let transparent = 0,
      opaque = 0;
    for (let index = 3; index < rgba.length; index += 4) {
      if ((rgba[index] ?? 255) < 20) transparent++;
      if ((rgba[index] ?? 0) > 235) opaque++;
    }
    bitmap.close();
    return {
      type: blob.type,
      transparent,
      opaque,
      width: canvas.width,
      height: canvas.height,
    };
  });
  expect(pixels.type).toBe("image/png");
  expect(pixels.width).toBe(800);
  expect(pixels.height).toBe(1000);
  expect(pixels.transparent).toBeGreaterThan(150_000);
  expect(pixels.opaque).toBeGreaterThan(150_000);

  await page.getByRole("button", { name: "Compare", exact: true }).click();
  const slider = page.getByRole("slider", {
    name: "Before and after comparison",
  });
  await slider.focus();
  await page.keyboard.press("ArrowRight");
  await expect(slider).toHaveValue("51");
  await page
    .getByRole("button", { name: "Lavender preview background" })
    .click();
  await expect(
    page.getByRole("button", { name: "Lavender preview background" }),
  ).toHaveAttribute("aria-pressed", "true");
  const downloadEvent = page.waitForEvent("download");
  await page.getByRole("link", { name: "Download PNG" }).click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toBe("good-dog-cutout.png");
  const saved = info.outputPath("good-dog-cutout.png");
  await download.saveAs(saved);
  expect((await readFile(saved)).subarray(0, 8)).toEqual(
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  );

  await page.getByRole("button", { name: "Copy image", exact: true }).click();
  await expect(page.getByRole("button", { name: "Copied!" })).toBeVisible();
  const copied = await page.evaluate(async () =>
    (await navigator.clipboard.read()).flatMap((item) => item.types),
  );
  expect(copied).toContain("image/png");
  await page.screenshot({
    path: info.outputPath("result.png"),
    fullPage: true,
  });

  await page.getByRole("button", { name: "Clear image" }).click();
  await page.getByRole("button", { name: "Paste image", exact: false }).click();
  await expect(output).toBeVisible({ timeout: 140_000 });
  await expect(page.getByText("clipboard.png", { exact: true })).toBeVisible();

  await context.setOffline(true);
  try {
    await page.reload();
    await expect(
      page.getByRole("region", { name: "Background remover", exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Try sample" }).click();
    await expect(output).toBeVisible({ timeout: 140_000 });
    await expect(
      page.getByText("You’re offline · cached models work here"),
    ).toBeVisible();
  } finally {
    await context.setOffline(false);
  }
  expect(errors).toEqual([]);
  expect(imageRequests).toEqual([]);
});

test("handles file upload, pasted files, drop, cancellation, invalid files, and clipboard denial", async ({
  page,
}) => {
  page.on("console", (message) => {
    if (message.type() === "error") console.error(message.text());
  });
  const failedRequests = new Set<string>();
  page.on("requestfailed", (request) => {
    const reason = request.failure()?.errorText ?? "Unknown network failure";
    if (!failedRequests.has(reason)) {
      failedRequests.add(reason);
      console.error("Request failed", reason, request.url());
    }
  });
  await page.goto("/");
  const input = page.getByLabel("Upload an image", { exact: true });
  await input.setInputFiles({
    name: "notes.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("not an image"),
  });
  await expect(page.getByRole("alert")).toContainText("Choose a JPG");
  await input.setInputFiles({
    name: "broken.png",
    mimeType: "image/png",
    buffer: Buffer.from("broken image"),
  });
  await expect(page.getByRole("alert")).toContainText("couldn’t be opened");
  await input.setInputFiles({
    name: "huge.png",
    mimeType: "image/png",
    buffer: Buffer.alloc(20 * 1024 * 1024 + 1),
  });
  await expect(page.getByRole("alert")).toContainText("over 20 MB");
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        read: () =>
          Promise.reject(new DOMException("Denied", "NotAllowedError")),
      },
    });
  });
  await page.getByRole("button", { name: "Paste image" }).click();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Clipboard access wasn’t available" }),
  ).toBeVisible();

  await input.setInputFiles("public/samples/dog.jpg");
  await expect(
    page.getByRole("button", { name: "Cancel processing" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Cancel processing" }).click();
  await expect(
    page.getByRole("button", { name: "Cancel processing" }),
  ).not.toBeVisible();
  await expect(
    page.getByRole("img", {
      name: "Your image with its background removed",
      exact: true,
    }),
  ).not.toBeVisible();

  for (const method of ["paste", "drop"] satisfies ("paste" | "drop")[]) {
    await page.evaluate(async (eventType) => {
      const blob = await (await fetch("/samples/dog.jpg")).blob();
      const files = new DataTransfer();
      files.items.add(
        new File([blob], "pasted-dog.jpg", { type: "image/jpeg" }),
      );
      if (eventType === "paste")
        document.dispatchEvent(
          new ClipboardEvent("paste", {
            clipboardData: files,
            bubbles: true,
            cancelable: true,
          }),
        );
      else
        window.dispatchEvent(
          new DragEvent("drop", {
            dataTransfer: files,
            bubbles: true,
            cancelable: true,
          }),
        );
    }, method);
    const output = page.getByRole("img", {
      name: "Your image with its background removed",
      exact: true,
    });
    await expect(output.or(page.getByRole("alert"))).toBeVisible({
      timeout: 140_000,
    });
    await expect(output).toBeVisible();
    await page.getByRole("button", { name: "Clear image" }).click();
  }
});

test("is usable on a small screen and provides PWA assets and install instructions", async ({
  page,
  request,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "Upload image", exact: true }),
  ).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > innerWidth,
  );
  expect(overflow).toBe(false);
  await page.screenshot({
    path: info.outputPath("mobile.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "Install app", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("dialog")).toContainText("Add to Home Screen");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).not.toBeVisible();
  const manifestResponse = await request.get("/manifest.webmanifest");
  expect(manifestResponse.ok()).toBe(true);
  const manifest: unknown = await manifestResponse.json();
  expect(manifest).toMatchObject({
    display: "standalone",
    start_url: "/",
    name: "Cutout — Background remover",
  });
  for (const path of [
    "/icons/icon-192.png",
    "/icons/icon-512.png",
    "/icons/maskable-512.png",
    "/icons/apple-touch-icon.png",
    "/sw.js",
  ]) {
    expect((await request.get(path)).ok()).toBe(true);
  }
});

import { expect, test } from "@playwright/test";

// Chromium's full headless mode can use the GPU. The default headless shell
// has no WebGPU adapter, so the other tests run the ISNet fallback.
test.use({ channel: "chromium" });

test("defaults to BiRefNet on WebGPU, removes a real background, and works offline", async ({
  page,
  context,
}) => {
  test.setTimeout(300_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/");
  const menu = page.getByRole("region", { name: "Model", exact: true });
  await expect(menu.getByRole("status")).toHaveText("No model downloaded");
  const birefnet = menu.locator('option[value="birefnet_lite_fp16"]');
  test.skip(
    await birefnet.isDisabled(),
    "This browser can't run BiRefNet: it needs WebGPU with FP16 shaders.",
  );
  const select = menu.getByRole("combobox", {
    name: "Background removal model",
  });
  await expect(select).toHaveValue("birefnet_lite_fp16");

  const output = page.getByRole("img", {
    name: "Your image with its background removed",
    exact: true,
  });
  const checkCutout = () =>
    output.evaluate(async (element) => {
      if (!(element instanceof HTMLImageElement))
        throw new Error("Missing output image");
      const blob = await (await fetch(element.src)).blob();
      const bitmap = await createImageBitmap(blob);
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Missing canvas context");
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      const rgba = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let transparent = 0;
      let opaque = 0;
      for (let index = 3; index < rgba.length; index += 4) {
        if ((rgba[index] ?? 255) < 20) transparent++;
        if ((rgba[index] ?? 0) > 235) opaque++;
      }
      // The sample's top-left corner is background; its bottom centre is the dog.
      const alpha = (x: number, y: number) =>
        rgba[(y * canvas.width + x) * 4 + 3] ?? -1;
      return {
        type: blob.type,
        width: canvas.width,
        height: canvas.height,
        transparent,
        opaque,
        corner: alpha(20, 20),
        subject: alpha(Math.round(canvas.width / 2), canvas.height - 40),
      };
    });

  await page.getByRole("button", { name: "Try sample", exact: true }).click();
  await expect(output).toBeVisible({ timeout: 240_000 });
  const first = await checkCutout();
  expect(first.type).toBe("image/png");
  expect(first.width).toBe(800);
  expect(first.height).toBe(1000);
  expect(first.transparent).toBeGreaterThan(150_000);
  expect(first.opaque).toBeGreaterThan(150_000);
  expect(first.corner).toBe(0);
  expect(first.subject).toBe(255);
  await expect(menu.getByRole("status")).toHaveText(
    "Downloaded on this device: BiRefNet Lite",
  );

  await page.getByRole("button", { name: "Clear image", exact: true }).click();
  await context.setOffline(true);
  await page.getByRole("button", { name: "Try sample", exact: true }).click();
  await expect(output).toBeVisible({ timeout: 120_000 });
  expect(await checkCutout()).toEqual(first);
  await context.setOffline(false);
  expect(errors).toEqual([]);
});

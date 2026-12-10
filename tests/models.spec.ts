import { expect, test } from "@playwright/test";

test("keeps downloaded models and deletes only the selected model", async ({
  page,
  context,
}) => {
  test.setTimeout(300_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/");
  await expect(page).toHaveTitle("Cutout");
  await expect(page.getByRole("link", { name: "Cutout home" })).toHaveCount(0);
  await expect(page.locator(".brand-mark")).toHaveCount(0);
  const menu = page.getByRole("region", { name: "Model", exact: true });
  await expect(menu.getByRole("status")).toHaveText("No model downloaded");
  const editor = await page
    .getByRole("region", { name: "Background remover", exact: true })
    .boundingBox();
  const modelMenu = await menu.boundingBox();
  expect(editor && modelMenu && modelMenu.y >= editor.y + editor.height).toBe(
    true,
  );
  const select = menu.getByRole("combobox", {
    name: "Background removal model",
  });
  await expect(select).toHaveValue("isnet_fp16");
  // Playwright's default headless shell has no WebGPU adapter.
  const birefnet = select.locator('option[value="birefnet_lite_fp16"]');
  await expect(birefnet).toBeDisabled();
  await expect(birefnet).toContainText("Needs WebGPU");
  await expect(
    menu.getByRole("button", { name: "Delete model", exact: true }),
  ).toHaveCount(0);
  await menu
    .getByRole("button", { name: "Download model", exact: true })
    .click();
  await expect(menu.getByRole("status")).toHaveText(
    "Downloaded on this device: ISNet FP16",
  );
  await expect(
    menu.getByRole("button", { name: "Download model", exact: true }),
  ).toHaveCount(0);
  await expect(
    menu.getByRole("button", { name: "Delete model", exact: true }),
  ).toBeEnabled();
  await page.reload();
  await expect(menu.getByRole("status")).toHaveText(
    "Downloaded on this device: ISNet FP16",
  );

  await select.selectOption("isnet_quint8");
  await context.setOffline(true);
  await menu
    .getByRole("button", { name: "Download model", exact: true })
    .click();
  await expect(menu.getByRole("alert")).toBeVisible();
  await expect(menu.getByRole("status")).toHaveText(
    "Downloaded on this device: ISNet FP16",
  );
  await select.selectOption("isnet_fp16");
  await page.getByRole("button", { name: "Try sample", exact: true }).click();
  const output = page.getByRole("img", {
    name: "Your image with its background removed",
    exact: true,
  });
  await expect(output).toBeVisible({ timeout: 140_000 });
  await context.setOffline(false);
  await page.getByRole("button", { name: "Clear image", exact: true }).click();

  const downloaded = ["ISNet FP16"];
  for (const model of [
    { id: "isnet_quint8", name: "ISNet INT8" },
    { id: "isnet", name: "ISNet FP32" },
  ]) {
    await select.selectOption(model.id);
    await menu
      .getByRole("button", { name: "Download model", exact: true })
      .click();
    downloaded.push(model.name);
    await expect(menu.getByRole("status")).toHaveText(
      `Downloaded on this device: ${downloaded.join(", ")}`,
    );
    await expect(
      menu.getByRole("button", { name: "Download model", exact: true }),
    ).toHaveCount(0);
    await expect(
      menu.getByRole("button", { name: "Delete model", exact: true }),
    ).toBeEnabled();
    await page.reload();
    await expect(select).toHaveValue(model.id);
    await expect(menu.getByRole("status")).toHaveText(
      `Downloaded on this device: ${downloaded.join(", ")}`,
    );
    await context.setOffline(true);
    await page.getByRole("button", { name: "Try sample", exact: true }).click();
    await expect(output).toBeVisible({ timeout: 140_000 });
    const hasTransparency = await output.evaluate(async (element) => {
      if (!(element instanceof HTMLImageElement))
        throw new Error("Missing result");
      const bitmap = await createImageBitmap(
        await (await fetch(element.src)).blob(),
      );
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Missing canvas");
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let transparent = 0;
      let opaque = 0;
      for (let index = 3; index < pixels.length; index += 4) {
        if ((pixels[index] ?? 255) < 20) transparent++;
        if ((pixels[index] ?? 0) > 235) opaque++;
      }
      return transparent > 150_000 && opaque > 150_000;
    });
    expect(hasTransparency).toBe(true);
    await context.setOffline(false);
    await page
      .getByRole("button", { name: "Clear image", exact: true })
      .click();
  }

  await context.setOffline(true);
  await menu.getByRole("button", { name: "Delete model", exact: true }).click();
  await expect(menu.getByRole("status")).toHaveText(
    "Downloaded on this device: ISNet FP16, ISNet INT8",
  );
  await page.reload();
  await expect(select).toHaveValue("isnet");
  await expect(menu.getByRole("status")).toHaveText(
    "Downloaded on this device: ISNet FP16, ISNet INT8",
  );
  await expect(
    menu.getByRole("button", { name: "Delete model", exact: true }),
  ).toHaveCount(0);
  await expect(
    menu.getByRole("button", { name: "Download model", exact: true }),
  ).toBeEnabled();
  await select.selectOption("isnet_quint8");
  await expect(
    menu.getByRole("button", { name: "Download model", exact: true }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Try sample", exact: true }).click();
  await expect(output).toBeVisible({ timeout: 140_000 });
  await page.getByRole("button", { name: "Clear image", exact: true }).click();
  await menu.getByRole("button", { name: "Delete model", exact: true }).click();
  await expect(menu.getByRole("status")).toHaveText(
    "Downloaded on this device: ISNet FP16",
  );
  await select.selectOption("isnet_fp16");
  await menu.getByRole("button", { name: "Delete model", exact: true }).click();
  await expect(menu.getByRole("status")).toHaveText("No model downloaded");
  await page.reload();
  await expect(menu.getByRole("status")).toHaveText("No model downloaded");
  await page.getByRole("button", { name: "Try sample", exact: true }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(output).not.toBeVisible();
  expect(errors).toEqual([]);
});

test("cancels a download without deleting the downloaded model", async ({
  page,
}) => {
  await page.goto("/");
  const menu = page.getByRole("region", { name: "Model", exact: true });
  await menu
    .getByRole("button", { name: "Download model", exact: true })
    .click();
  await expect(menu.getByRole("status")).toHaveText(
    "Downloaded on this device: ISNet FP16",
  );
  await menu.getByRole("combobox").selectOption("isnet");
  await menu
    .getByRole("button", { name: "Download model", exact: true })
    .click();
  await menu
    .getByRole("button", { name: "Cancel download", exact: true })
    .click();
  await expect(
    menu.getByRole("button", { name: "Download model", exact: true }),
  ).toBeEnabled();
  await expect(menu.getByRole("status")).toHaveText(
    "Downloaded on this device: ISNet FP16",
  );
  await page.reload();
  await expect(menu.getByRole("status")).toHaveText(
    "Downloaded on this device: ISNet FP16",
  );
});

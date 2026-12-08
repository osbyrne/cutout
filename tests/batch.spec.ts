import { expect, test, type Download, type Page } from "@playwright/test";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function collectDownloads(page: Page) {
  const downloads: Download[] = [];
  page.on("download", (download) => downloads.push(download));
  return downloads;
}

async function expectPngs(downloads: Download[], names: string[]) {
  expect(
    downloads.map((download) => download.suggestedFilename()).sort(),
  ).toEqual([...names].sort());
  for (const download of downloads) {
    const path = await download.path();
    expect((await readFile(path)).subarray(0, 8)).toEqual(png);
  }
}

test("processes several selected images and downloads each cutout", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const downloads = collectDownloads(page);
  await page.goto("/");
  const dog = await readFile("public/samples/dog.jpg");
  await page.getByLabel("Upload an image", { exact: true }).setInputFiles([
    { name: "first.jpg", mimeType: "image/jpeg", buffer: dog },
    { name: "second.jpg", mimeType: "image/jpeg", buffer: dog },
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hi") },
  ]);
  await expect(page.getByText("2 images")).toBeVisible();
  await expect(page.getByText("1 other file ignored")).toBeVisible();
  await expect(page.getByText("Finished · 2 downloaded")).toBeVisible({
    timeout: 170_000,
  });
  const list = page.getByRole("list", { name: "Images in this batch" });
  await expect(list.getByText("Downloaded")).toHaveCount(2);
  await expect(page.getByText(/Processing up to \d at a time/)).toBeVisible();
  await expect.poll(() => downloads.length).toBe(2);
  await expectPngs(downloads, ["first-cutout.png", "second-cutout.png"]);
  await page.getByRole("button", { name: "Done" }).click();
  await expect(
    page.getByRole("button", { name: "Upload folder", exact: true }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

test("processes a folder's images, skips other files, and can be cancelled", async ({
  page,
}) => {
  const root = await mkdtemp(join(tmpdir(), "cutout-batch-"));
  const folder = join(root, "photos");
  await mkdir(join(folder, "a"), { recursive: true });
  await mkdir(join(folder, "b"), { recursive: true });
  await copyFile("public/samples/dog.jpg", join(folder, "a", "dog.jpg"));
  await copyFile("public/samples/dog.jpg", join(folder, "b", "dog.jpg"));
  await writeFile(join(folder, "readme.txt"), "not an image");
  await writeFile(join(folder, "a", "._dog.jpg"), "macOS metadata");
  await writeFile(join(folder, "broken.png"), "broken image");

  const downloads = collectDownloads(page);
  await page.goto("/");
  await page
    .getByLabel("Upload a folder of images", { exact: true })
    .setInputFiles(folder);
  await expect(page.getByText("3 images")).toBeVisible();
  await expect(page.getByText("2 other files ignored")).toBeVisible();
  await expect(
    page.getByText("Finished · 2 downloaded, 1 skipped"),
  ).toBeVisible({ timeout: 170_000 });
  await expect(
    page.getByText(/Skipped · This image couldn’t be opened/),
  ).toBeVisible();
  await expect.poll(() => downloads.length).toBe(2);
  // Same-named images from different subfolders get distinct names.
  await expectPngs(downloads, ["a-dog-cutout.png", "b-dog-cutout.png"]);

  // A new batch can be cancelled and resumed.
  await page.getByRole("button", { name: "Done" }).click();
  await page
    .getByLabel("Upload a folder of images", { exact: true })
    .setInputFiles(folder);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByText(/^Cancelled ·/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Resume" })).toBeVisible();
  await page.getByRole("button", { name: "Close batch" }).click();
  await expect(
    page.getByRole("button", { name: "Upload image", exact: true }),
  ).toBeVisible();
});

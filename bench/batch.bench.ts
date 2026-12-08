import { expect, test, type Page } from "@playwright/test";
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  appendFile,
  copyFile,
  mkdir,
  mkdtemp,
  writeFile,
} from "node:fs/promises";
import { cpus, platform, release, tmpdir, totalmem } from "node:os";
import { join } from "node:path";

/**
 * Measures batch throughput for worker × thread configurations.
 *
 * Environment:
 * - BENCH_CONFIGS: comma-separated `workers x threads` pairs; 0 threads means
 *   every core (the library default).
 * - BENCH_RUNS: repetitions of the whole matrix (default 3).
 * - BENCH_OUT: CSV path (default bench/results/<cpu>-<cores>c-<memory>gb.csv).
 */
const configs = (
  process.env.BENCH_CONFIGS ?? "1x0,2x0,3x0,4x0,1x4,2x4,3x2,4x2,6x1,8x1"
)
  .split(",")
  .map((pair) => {
    const [workers, threads] = pair.split("x").map(Number);
    if (!workers || threads === undefined || Number.isNaN(threads))
      throw new Error(`Invalid config ${pair}`);
    return { workers, threads };
  });
const runs = Number(process.env.BENCH_RUNS ?? 3);
const cores = cpus().length;
const cpu = cpus()[0]?.model.trim() ?? "unknown";
const memoryGb = Math.round(totalmem() / 1024 ** 3);
const slug = `${cpu.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${cores}c-${memoryGb}gb`;
const out = process.env.BENCH_OUT ?? join("bench", "results", `${slug}.csv`);

const sets = [
  { name: "small", width: 800, height: 1000, images: 12 },
  { name: "large", width: 3000, height: 3750, images: 8 },
] as const;

const columns = [
  "date",
  "cpu",
  "cores",
  "memory_gb",
  "os",
  "browser",
  "model",
  "set",
  "width",
  "height",
  "images",
  "workers",
  "threads_per_worker",
  "run",
  "seconds",
  "images_per_min",
  "decode_ms",
  "inference_ms",
  "encode_ms",
  "peak_rss_extra_mb",
] as const;

/** Resident memory of every Playwright browser process, in MB. */
function browserRss() {
  const lines = execSync("ps -axo rss=,command=").toString().split("\n");
  let kb = 0;
  for (const line of lines)
    if (line.includes("ms-playwright"))
      kb += Number(line.trim().split(/\s+/)[0] ?? 0) || 0;
  return kb / 1024;
}

/** Writes the sample photo, resized in the browser, `count` times as JPEG. */
async function makeSet(page: Page, folder: string, set: (typeof sets)[number]) {
  await mkdir(folder, { recursive: true });
  const base64 = await page.evaluate(async ({ width, height }) => {
    const bitmap = await createImageBitmap(
      await (await fetch("/samples/dog.jpg")).blob(),
    );
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, width, height);
    const blob = await canvas.convertToBlob({
      type: "image/jpeg",
      quality: 0.92,
    });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  }, set);
  const first = join(folder, "photo-01.jpg");
  await writeFile(first, Buffer.from(base64, "base64"));
  for (let index = 2; index <= set.images; index++)
    await copyFile(
      first,
      join(folder, `photo-${String(index).padStart(2, "0")}.jpg`),
    );
}

/** Mean stage durations per image from the workers' stage logs. */
function stageTimes(lines: string[]) {
  const byWorker = new Map<string, { key: string; at: number }[]>();
  for (const line of lines) {
    const [, id, key, , at] = line.split(" ");
    if (!id || !key || !at) continue;
    byWorker.set(id, [...(byWorker.get(id) ?? []), { key, at: Number(at) }]);
  }
  const totals = { decode: 0, inference: 0, encode: 0, images: 0 };
  for (const events of byWorker.values()) {
    for (let index = 0; index + 4 < events.length; index++) {
      if (events[index]?.key !== "compute:decode") continue;
      const [decode, inference, mask, , done] = events.slice(index, index + 5);
      if (!decode || !inference || !mask || !done) continue;
      totals.decode += inference.at - decode.at;
      totals.inference += mask.at - inference.at;
      totals.encode += done.at - mask.at;
      totals.images++;
    }
  }
  const mean = (value: number) =>
    totals.images ? Math.round(value / totals.images) : "";
  return {
    decode_ms: mean(totals.decode),
    inference_ms: mean(totals.inference),
    encode_ms: mean(totals.encode),
  };
}

async function runBatch(page: Page, folder: string) {
  const stages: string[] = [];
  const listener = (message: { text: () => string }) => {
    if (message.text().startsWith("cutout.bench.stage"))
      stages.push(message.text());
  };
  page.on("console", listener);
  const baseline = browserRss();
  let peak = baseline;
  const sampler = setInterval(() => {
    peak = Math.max(peak, browserRss());
  }, 250);
  const started = performance.now();
  try {
    await page
      .getByLabel("Upload a folder of images", { exact: true })
      .setInputFiles(folder);
    await expect(page.getByText(/^Finished ·/)).toBeVisible({
      timeout: 30 * 60 * 1000,
    });
  } finally {
    clearInterval(sampler);
    page.off("console", listener);
  }
  const seconds = (performance.now() - started) / 1000;
  await expect(page.getByText(/^Finished · \d+ downloaded$/)).toBeVisible();
  await page.getByRole("button", { name: "Done" }).click();
  return {
    seconds,
    peakExtraMb: Math.round(peak - baseline),
    ...stageTimes(stages),
  };
}

async function configure(page: Page, workers: number, threads: number) {
  await page.evaluate(
    ([workers, threads]) => {
      localStorage.setItem("bench-workers", String(workers));
      localStorage.setItem("bench-threads", String(threads));
    },
    [workers, threads],
  );
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Upload folder", exact: true }),
  ).toBeVisible();
  // Let the reload's own work settle before measuring.
  await page.waitForTimeout(1_500);
}

test("batch throughput by workers and threads", async ({ page, browser }) => {
  await page.goto("/");
  const root = await mkdtemp(join(tmpdir(), "cutout-bench-"));
  for (const set of sets) await makeSet(page, join(root, set.name), set);

  // Warm-up: caches the model and runtime and warms the browser. Not recorded.
  await configure(page, 1, 0);
  await runBatch(page, join(root, "small"));

  await mkdir(join(out, ".."), { recursive: true });
  if (!existsSync(out)) await writeFile(out, `${columns.join(",")}\n`);
  const fixed = {
    date: new Date().toISOString().slice(0, 10),
    cpu,
    cores,
    memory_gb: memoryGb,
    os: `${platform()} ${release()}`,
    browser: `Chromium ${browser.version()}`,
    model: "isnet_fp16",
  };

  // Each run walks the whole matrix so slow drift (heat, background load)
  // spreads across every configuration instead of landing on one.
  for (let run = 1; run <= runs; run++) {
    for (const set of sets) {
      for (const { workers, threads } of configs) {
        await configure(page, workers, threads);
        const result = await runBatch(page, join(root, set.name));
        const row = {
          ...fixed,
          set: set.name,
          width: set.width,
          height: set.height,
          images: set.images,
          workers,
          threads_per_worker: threads || cores,
          run,
          seconds: Number(result.seconds.toFixed(2)),
          images_per_min: Number(
            ((set.images / result.seconds) * 60).toFixed(2),
          ),
          decode_ms: result.decode_ms,
          inference_ms: result.inference_ms,
          encode_ms: result.encode_ms,
          peak_rss_extra_mb: result.peakExtraMb,
        } satisfies Record<(typeof columns)[number], string | number>;
        console.log(JSON.stringify(row));
        await appendFile(
          out,
          `${columns.map((column) => JSON.stringify(row[column])).join(",")}\n`,
        );
      }
    }
  }
});

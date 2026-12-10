# Batch benchmarks

These benchmarks measure how fast a batch finishes for different numbers of workers and ONNX Runtime threads per worker. They answer one question: how many images should Cutout process at once?

Measured on an Apple M2 (4 performance and 4 efficiency cores, 8 GB) with Chromium 156 on macOS, December 2026. Raw data: [`bench/results/apple-m2-8c-8gb.csv`](../bench/results/apple-m2-8c-8gb.csv), with one row per batch (60 batches).

![Batch throughput by workers and threads on an Apple M2](benchmarks/batch-throughput.svg)

## Results

| Workers × threads           | 0.8 MP photos: images/min (range) | 11.3 MP photos: images/min (range) | 0.8 MP photos: inference per image | 11.3 MP photos: inference per image | Peak extra memory (11.3 MP photos) |
| --------------------------- | --------------------------------: | ---------------------------------: | ---------------------------------: | ----------------------------------: | ---------------------------------: |
| 1 × 8                       |                  22.0 (21.7–22.3) |                   19.9 (19.5–20.1) |                             2.66 s |                              2.76 s |                   1.6 GB (1.6–1.6) |
| 2 × 8 (current app setting) |                  22.1 (21.2–22.7) |                   21.4 (20.4–22.2) |                             5.23 s |                              5.26 s |                   1.0 GB (0.8–1.2) |
| 3 × 8                       |                  21.3 (20.6–21.8) |                   21.2 (20.8–21.9) |                             8.05 s |                              7.32 s |                   0.8 GB (0.5–1.1) |
| 4 × 8                       |                  21.3 (20.4–22.3) |                   20.9 (20.3–21.6) |                            10.72 s |                             10.60 s |                   1.4 GB (1.1–1.9) |
| 1 × 4                       |                  20.7 (20.3–21.1) |                   19.0 (18.4–19.6) |                             2.84 s |                              2.92 s |                   1.1 GB (0.8–1.5) |
| 2 × 4                       |                  25.4 (25.4–25.5) |                   24.0 (23.7–24.5) |                             4.59 s |                              4.66 s |                   1.1 GB (0.8–1.7) |
| 3 × 2                       |                  24.6 (24.3–24.7) |                   22.8 (22.2–23.4) |                             7.09 s |                              6.66 s |                   1.2 GB (0.8–1.8) |
| 4 × 2                       |              **26.6** (26.4–26.8) |               **26.1** (25.8–26.4) |                             8.63 s |                              8.56 s |                   1.6 GB (1.2–1.8) |
| 6 × 1                       |                  23.6 (23.2–24.0) |                   19.8 (19.6–20.0) |                            14.37 s |                             12.75 s |                   0.8 GB (0.1–2.2) |
| 8 × 1                       |                  22.1 (21.9–22.6) |                   22.7 (22.2–23.4) |                            16.26 s |                             18.58 s |                   2.4 GB (2.0–2.9) |

Throughput is the mean of 3 runs, with the slowest and fastest run in parentheses. The fastest configuration for each image set is bold. Peak extra memory is the browser's approximate peak resident memory during the 11.3 MP batches (see _Measurements_).

## Findings

- **More workers don't help while each one uses every core.** From 1 to 4 workers at 8 threads each, throughput stays between 21 and 22 images per minute. Each inference slows down in proportion (2.7 s with one worker, 10.7 s with four) because the workers compete for the same 8 cores. The app's current setting, 2 workers × 8 threads, is no faster than a single worker.
- **One worker barely benefits from extra threads.** A single worker with 4 threads infers an image in 2.84 s, and with 8 threads in 2.66 s. ONNX Runtime's threading scales poorly past 4 threads on this CPU, so the remaining cores are better spent on separate images.
- **Splitting the cores between workers is fastest.** 4 workers × 2 threads processes 26.6 small or 26.1 large images per minute, which is 20% and 22% faster than the current setting. 2 workers × 4 threads is 12–15% faster.
- **Too many single-threaded workers lose the gain again.** Each worker loads its own copy of the model, and 8 single-threaded workers used the most memory (about 2.4 GB).
- **Inference dominates.** With one worker, decoding takes about 0.06 s and masking plus PNG encoding about 0.14 s for an 11.3 MP photo, against about 2.7 s of inference. Image size barely changes throughput, so running decoding and encoding alongside another image's inference gains little. Running inferences side by side is what matters.

## Method

### Setup

- **Build.** A production build made with `VITE_BENCH=1` (`dist-bench/`), served by `vite preview` with the same cross-origin isolation headers as production. The flag compiles in three hooks that production builds leave out:
  - `localStorage["bench-workers"]` forces the worker count and lifts the memory budget, so it can't cap the count.
  - `localStorage["bench-threads"]` sets ONNX Runtime's threads per worker. `@imgly/background-removal` always uses `navigator.hardwareConcurrency` threads, so the worker overrides that property before it creates its inference session. `0` keeps the default of every core.
  - Each worker logs a timestamp at every `compute:` progress step (decode, inference, mask, encode), tagged with a random worker ID.
- **Browser.** Playwright's bundled headless Chromium, one page, a 1440 × 1080 viewport.
- **Model.** ISNet FP16 (`isnet_fp16`, 88 MB), the default in browsers without WebGPU. BiRefNet runs on the GPU in a single worker, so these CPU worker and thread settings don't apply to it.
- **Images.** The bundled sample photo (`public/samples/dog.jpg`), redrawn in the browser and saved as JPEG at quality 0.92:
  - **small:** 12 copies at 800 × 1000 (0.8 MP).
  - **large:** 8 copies at 3000 × 3750 (11.3 MP), about the size of a phone photo.

### Procedure

1. Generate both image folders in a temporary directory.
2. Run one unrecorded warm-up batch, so the model and runtime are cached and the browser is warm.
3. For each run, for each image set, for each configuration:
   1. Store the configuration in `localStorage` and reload the page.
   2. Wait 1.5 seconds for the reload to settle.
   3. Choose the folder with **Upload folder**.
   4. Stop the clock when the panel shows **Finished**.

Each run goes through the whole matrix before the next run starts, so slow drift, such as heat or background load, spreads across every configuration.

### Measurements

- **Images per minute:** images in the batch divided by the time from choosing the folder until the panel shows **Finished**. This includes validation, starting each worker, loading the model into each worker, inference, PNG encoding, and the download queue. It is what a person waits for.
- **Inference per image:** mean time between a worker's `compute:inference` and `compute:mask` steps. When several workers run at once, each inference is slower but more run in parallel.
- **Decode and encode:** time from `compute:decode` to `compute:inference`, and from `compute:mask` to the end of `compute:encode`. These are in the CSV.
- **Peak extra memory:** the highest total resident memory (RSS) of all Playwright browser processes, sampled every 250 ms, minus the total before the batch. RSS is approximate. macOS compresses and swaps memory under pressure, so this undercounts on a busy machine and varies between runs.

### Limitations

- One machine and one browser. Chromium's WebAssembly threading differs from Safari's and Firefox's, and the best split depends on the CPU's core types.
- The rest of the machine wasn't idle-isolated. The ranges show how much runs varied.
- Repeated copies of one photo. Real folders mix sizes, but inference always runs on a 1024 × 1024 resize, so image size mainly affects decoding, masking, and encoding.

## Reproduce

```sh
bun run bench        # writes bench/results/<cpu>-<cores>c-<memory>gb.csv
bun run bench:chart  # redraws docs/benchmarks/batch-throughput.svg and prints the table
```

Set `BENCH_CONFIGS` (for example `1x0,2x4,4x2`, where `0` threads means every core), `BENCH_RUNS` (default 3), or `BENCH_OUT` to change the matrix or the output file. A full run on the Apple M2 took about 45 minutes. Results append to an existing CSV, so delete it first for a fresh run.

The harness is [`bench/batch.bench.ts`](../bench/batch.bench.ts), configured by [`bench/playwright.config.ts`](../bench/playwright.config.ts). The chart and table come from [`bench/chart.ts`](../bench/chart.ts).

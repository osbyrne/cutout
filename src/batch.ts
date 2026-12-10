import {
  createRemover,
  outputFilename,
  probeImage,
  type Remover,
} from "./image";
import type { Engine, ModelId } from "./model-catalog";

/** A file to process, with its path inside a selected or dropped folder. */
export type BatchFile = { file: File; path: string };

export type BatchStatus =
  | { kind: "queued" }
  | { kind: "checking" }
  | { kind: "waiting"; width: number; height: number }
  | { kind: "processing"; width: number; height: number }
  | { kind: "saved"; width: number; height: number }
  | { kind: "skipped"; message: string }
  | { kind: "failed"; message: string };

export type BatchPlan = {
  /** Most images processed at once, each in its own worker. */
  workers: number;
  /** Memory the batch may reserve, in bytes. */
  budget: number;
};

const MB = 1024 ** 2;
const GB = 1024 ** 3;

/**
 * Estimates how much memory a batch may use. Chromium reports approximate
 * device memory (capped at 8 GB); other browsers fall back to assuming 4 GB.
 */
export function memoryBudget(): number {
  const reported = (navigator as Navigator & { deviceMemory?: number })
    .deviceMemory;
  const device = reported && reported > 0 ? reported * GB : 4 * GB;
  return Math.min(Math.max(device * 0.4, 768 * MB), 3 * GB);
}

/** Model bytes, the copy ONNX Runtime makes, its arena, and the WASM runtime. */
export const workerCost = (modelBytes: number) => modelBytes * 3 + 160 * MB;

/**
 * Peak memory for one image inside a worker: the decoded RGBA tensor, the
 * resized mask, the output canvas and pixels, and the encoded PNG.
 */
export const imageCost = (width: number, height: number) =>
  width * height * 20 + 32 * MB;

export function planBatch(
  modelBytes: number,
  budget = memoryBudget(),
  engine: Engine = "imgly",
) {
  // Benchmark builds (VITE_BENCH=1) can force the worker count; see bench/.
  if (import.meta.env.VITE_BENCH === "1") {
    const workers = Number(localStorage.getItem("bench-workers"));
    if (workers) return { workers, budget: 64 * GB } satisfies BatchPlan;
  }
  // The GPU runs one image at a time, and each worker would hold its own copy
  // of the model's GPU buffers.
  if (engine === "webgpu") return { workers: 1, budget } satisfies BatchPlan;
  // Each worker's ONNX Runtime session uses every core, so extra workers mostly
  // compete for the same cores. docs/benchmarks.md measures the alternatives.
  const cpuLimit = Math.max(
    1,
    Math.min(3, Math.floor((navigator.hardwareConcurrency || 2) / 3)),
  );
  const typical = workerCost(modelBytes) + imageCost(4000, 3000);
  const memoryLimit = Math.floor(budget / typical);
  return {
    workers: Math.max(1, Math.min(cpuLimit, memoryLimit)),
    budget,
  } satisfies BatchPlan;
}

/** Output names. Duplicate names inside folders include their subfolders. */
export function downloadNames(files: readonly BatchFile[]) {
  const counts = new Map<string, number>();
  for (const { file } of files)
    counts.set(file.name, (counts.get(file.name) ?? 0) + 1);
  return files.map(({ file, path }) => {
    if ((counts.get(file.name) ?? 0) < 2) return outputFilename(file.name);
    const inner = path.split("/").filter(Boolean).slice(1).join("-");
    return outputFilename(inner || file.name);
  });
}

/**
 * Saves blobs as downloads one at a time with a short gap, since browsers can
 * drop downloads started in the same instant. Each returned promise resolves
 * once the download has started and its object URL is revoked, so the blob
 * can be garbage-collected.
 */
export function createDownloader() {
  let queue = Promise.resolve();
  return (blob: Blob, filename: string) => {
    const saved = queue.then(
      () =>
        new Promise<void>((resolve) => {
          const url = URL.createObjectURL(blob);
          const link = document.createElement("a");
          link.href = url;
          link.download = filename;
          link.hidden = true;
          document.body.append(link);
          link.click();
          link.remove();
          setTimeout(() => {
            URL.revokeObjectURL(url);
            resolve();
          }, 1_500);
        }),
    );
    queue = queue.then(
      () => new Promise((resolve) => setTimeout(resolve, 250)),
    );
    return saved;
  };
}

/**
 * Processes images through a pipeline: validation reads ahead of inference,
 * a memory-limited pool of workers removes backgrounds, and finished PNGs are
 * handed to `save` and released as soon as it resolves.
 *
 * Every live worker, in-flight image, and undownloaded PNG reserves an
 * estimate of its memory. Extra workers start only while they fit, and images
 * wait their turn until they fit. An image larger than the budget still runs
 * once no other image is in flight.
 */
export async function runBatch(options: {
  files: readonly BatchFile[];
  /** Indices of `files` to process, in order. */
  indices: readonly number[];
  model: ModelId;
  modelBytes: number;
  plan: BatchPlan;
  signal: AbortSignal;
  onStatus: (index: number, status: BatchStatus) => void;
  save: (blob: Blob, filename: string) => Promise<void>;
}) {
  const { files, indices, signal, plan, onStatus } = options;
  const names = downloadNames(files);
  const lanes = Math.max(1, Math.min(plan.workers, indices.length));
  const baseCost = workerCost(options.modelBytes);
  const ready: { index: number; width: number; height: number }[] = [];
  let checked = false;
  let reserved = 0;
  let imagesInFlight = 0;
  let waiters: (() => void)[] = [];

  const changed = () => {
    const current = waiters;
    waiters = [];
    for (const wake of current) wake();
  };
  const nextChange = async () => {
    await new Promise<void>((resolve) => waiters.push(resolve));
    signal.throwIfAborted();
  };
  /** Starts a worker only when it fits now; spare lanes simply stay idle. */
  const tryReserveWorker = () => {
    if (reserved > 0 && reserved + baseCost > plan.budget) return false;
    reserved += baseCost;
    return true;
  };
  /** Images reserve memory in arrival order and wait until they fit. */
  const imageQueue: object[] = [];
  const reserveImage = async (bytes: number) => {
    const ticket = {};
    imageQueue.push(ticket);
    try {
      while (
        imageQueue[0] !== ticket ||
        (imagesInFlight > 0 && reserved + bytes > plan.budget)
      )
        await nextChange();
    } finally {
      imageQueue.splice(imageQueue.indexOf(ticket), 1);
      changed();
    }
    reserved += bytes;
    imagesInFlight++;
  };
  const release = (bytes: number, image: boolean) => {
    reserved -= bytes;
    if (image) imagesInFlight--;
    changed();
  };

  // Stage 1: validate and measure images a little ahead of the workers.
  const validate = async () => {
    try {
      for (const index of indices) {
        while (ready.length >= lanes) await nextChange();
        signal.throwIfAborted();
        const file = files[index]?.file;
        if (!file) continue;
        onStatus(index, { kind: "checking" });
        try {
          const size = await probeImage(file, signal);
          ready.push({ index, ...size });
          onStatus(index, { kind: "waiting", ...size });
        } catch (error) {
          signal.throwIfAborted();
          onStatus(index, {
            kind: "skipped",
            message:
              error instanceof Error ? error.message : "Couldn’t be opened.",
          });
        }
        changed();
      }
    } finally {
      checked = true;
      changed();
    }
  };

  // Stage 2: each lane owns at most one worker and one image at a time.
  const lane = async () => {
    let remover: Remover | null = null;
    const stopWorker = () => {
      if (!remover) return;
      remover.terminate();
      remover = null;
      release(baseCost, false);
    };
    try {
      for (;;) {
        while (!ready.length && !checked) await nextChange();
        if (!ready.length) return;
        if (!remover?.alive()) {
          stopWorker();
          if (!tryReserveWorker()) {
            await nextChange();
            continue;
          }
          remover = createRemover();
        }
        const item = ready.shift();
        if (!item) continue;
        changed();
        const file = files[item.index]?.file;
        if (!file) continue;
        const cost = imageCost(item.width, item.height);
        await reserveImage(cost);
        const size = { width: item.width, height: item.height };
        onStatus(item.index, { kind: "processing", ...size });
        let image: Blob;
        try {
          image = await remover.run(file, options.model, signal);
        } catch (error) {
          release(cost, true);
          signal.throwIfAborted();
          // A failed inference may leave the session unusable; start fresh.
          stopWorker();
          onStatus(item.index, {
            kind: "failed",
            message:
              error instanceof Error
                ? error.message
                : "Background removal failed.",
          });
          continue;
        }
        // Keep only the encoded PNG reserved until its download starts.
        reserved += image.size;
        release(cost, true);
        onStatus(item.index, { kind: "saved", ...size });
        const name = names[item.index] ?? outputFilename(file.name);
        void options
          .save(image, name)
          .catch(() => undefined)
          .finally(() => release(image.size, false));
      }
    } finally {
      stopWorker();
    }
  };

  signal.addEventListener("abort", changed);
  try {
    const results = await Promise.allSettled([
      validate(),
      ...Array.from({ length: lanes }, lane),
    ]);
    signal.throwIfAborted();
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  } finally {
    signal.removeEventListener("abort", changed);
  }
}

function isFileEntry(entry: FileSystemEntry): entry is FileSystemFileEntry {
  return entry.isFile;
}

function isDirectoryEntry(
  entry: FileSystemEntry,
): entry is FileSystemDirectoryEntry {
  return entry.isDirectory;
}

/** Reads every file inside dropped files and folders, recursively. */
export async function filesFromEntries(
  entries: readonly FileSystemEntry[],
): Promise<BatchFile[]> {
  const files: BatchFile[] = [];
  const walk = async (entry: FileSystemEntry): Promise<void> => {
    if (isFileEntry(entry)) {
      const file = await new Promise<File>((resolve, reject) =>
        entry.file(resolve, reject),
      );
      files.push({ file, path: entry.fullPath.replace(/^\//, "") });
    } else if (isDirectoryEntry(entry)) {
      const reader = entry.createReader();
      for (;;) {
        const children = await new Promise<FileSystemEntry[]>(
          (resolve, reject) => reader.readEntries(resolve, reject),
        );
        if (!children.length) break;
        for (const child of children) await walk(child);
      }
    }
  };
  for (const entry of entries) await walk(entry);
  return files;
}

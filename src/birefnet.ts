import * as Effect from "effect/Effect";
import * as ort from "ort-webgpu/webgpu";
import {
  modelCacheName,
  webgpuInputSize as size,
  webgpuModel,
  webgpuRuntimeKeys,
  type Manifest,
} from "./model-catalog";
import { assetUrl, readManifestEffect } from "./models";

type Progress = (key: string, current: number, total: number) => void;

/** Reassembles a downloaded resource from the model cache with bounded concurrency. */
const loadResource = Effect.fnUntraced(function* (
  manifest: Manifest,
  key: string,
) {
  const resource = manifest[key];
  if (!resource)
    return yield* Effect.fail(new Error(`Missing model resource: ${key}`));
  const cache = yield* Effect.tryPromise(() => caches.open(modelCacheName));
  const bytes = new Uint8Array(resource.size);
  yield* Effect.forEach(
    resource.chunks,
    (chunk) =>
      Effect.tryPromise(async () => {
        const [start, end] = chunk.offsets;
        if (start < 0 || end < start || end > resource.size)
          throw new Error(`Invalid chunk offsets: ${chunk.name}`);
        const url = assetUrl(chunk.name);
        const response = (await cache.match(url)) ?? (await fetch(url));
        if (!response.ok) throw new Error(`Missing model chunk: ${chunk.name}`);
        const part = new Uint8Array(await response.arrayBuffer());
        if (part.byteLength !== end - start)
          throw new Error(`Incomplete model chunk: ${chunk.name}`);
        bytes.set(part, start);
      }),
    { concurrency: 4, discard: true },
  );
  return bytes;
});

const createSessionEffect = Effect.scoped(
  Effect.gen(function* () {
    const manifest = yield* readManifestEffect;
    // Load the runtime first and release its Uint8Arrays before allocating the
    // 115 MB model buffer, keeping peak load memory down.
    const urls = yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const wasm = yield* loadResource(manifest, webgpuRuntimeKeys.wasm);
        const mjs = yield* loadResource(manifest, webgpuRuntimeKeys.mjs);
        return {
          wasm: URL.createObjectURL(
            new Blob([wasm], { type: "application/wasm" }),
          ),
          mjs: URL.createObjectURL(
            new Blob([mjs], { type: "text/javascript" }),
          ),
        };
      }),
      (allocated) =>
        Effect.sync(() => {
          URL.revokeObjectURL(allocated.wasm);
          URL.revokeObjectURL(allocated.mjs);
        }),
    );
    const model = yield* loadResource(manifest, `/models/${webgpuModel}`);
    return yield* Effect.tryPromise(() => {
      // The GPU does the work. One thread avoids spawning WebAssembly
      // threads, which would need the runtime script at a real URL.
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.wasmPaths = urls;
      ort.env.logLevel = "error";
      return ort.InferenceSession.create(model, {
        executionProviders: ["webgpu"],
        graphOptimizationLevel: "all",
        // Only errors. The graph's harmless optimizer warnings would
        // otherwise fill the console.
        logSeverityLevel: 3,
      });
    });
  }),
);

let session: Promise<ort.InferenceSession> | null = null;

/** Loads BiRefNet once per worker, so a batch reuses the session. */
function loadSession() {
  if (!session) {
    const pending = Effect.runPromise(createSessionEffect);
    session = pending;
    pending.catch(() => {
      if (session === pending) session = null;
    });
  }
  return session;
}

// ImageNet normalization tables, as BiRefNet was trained with.
function normalizationTable(mean: number, deviation: number): Float32Array {
  const table = new Float32Array(256);
  const scale = 255 * deviation;
  const offset = 255 * mean;
  for (let value = 0; value < 256; value++)
    table[value] = (value - offset) / scale;
  return table;
}
const lutR = normalizationTable(0.485, 0.229);
const lutG = normalizationTable(0.456, 0.224);
const lutB = normalizationTable(0.406, 0.225);

const acquireCanvas = (width: number, height: number) =>
  Effect.acquireRelease(
    Effect.sync(() => new OffscreenCanvas(width, height)),
    (canvas) =>
      Effect.sync(() => {
        canvas.width = 0;
        canvas.height = 0;
      }),
  );

/**
 * Removes the background with BiRefNet Lite. The model sees the picture
 * resized to 1024 × 1024. Its mask is scaled back up and applied as the alpha
 * channel of the original pixels, so the output keeps the original size.
 */
export function removeBackground(
  image: Blob,
  progress: Progress,
): Promise<Blob> {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        progress(`fetch:/models/${webgpuModel}`, 0, 1);
        const model = yield* Effect.tryPromise(() => loadSession());
        const inputName = model.inputNames[0];
        const outputName = model.outputNames[0];
        if (!inputName || !outputName)
          return yield* Effect.fail(
            new Error("BiRefNet model inputs or outputs are missing"),
          );

        progress("compute:decode", 0, 1);
        const bitmap = yield* Effect.acquireRelease(
          Effect.tryPromise(() => createImageBitmap(image)),
          (value) => Effect.sync(() => value.close()),
        );
        const { width, height } = bitmap;
        const plane = size * size;
        const plane2 = plane * 2;

        const pixels = yield* Effect.scoped(
          Effect.gen(function* () {
            const resized = yield* acquireCanvas(size, size);
            const resizedContext = resized.getContext("2d", {
              willReadFrequently: true,
            });
            if (!resizedContext)
              return yield* Effect.fail(new Error("Canvas is unavailable"));
            resizedContext.imageSmoothingQuality = "high";
            resizedContext.drawImage(bitmap, 0, 0, size, size);
            return resizedContext.getImageData(0, 0, size, size).data;
          }),
        );

        const data = new Float32Array(3 * plane);
        for (let i = 0, p = 0; i < plane; i++, p += 4) {
          data[i] = lutR[pixels[p] ?? 0] ?? 0;
          data[plane + i] = lutG[pixels[p + 1] ?? 0] ?? 0;
          data[plane2 + i] = lutB[pixels[p + 2] ?? 0] ?? 0;
        }

        progress("compute:inference", 0, 1);
        const mask = yield* Effect.scoped(
          Effect.gen(function* () {
            const outputs = yield* Effect.acquireRelease(
              Effect.scoped(
                Effect.gen(function* () {
                  const input = yield* Effect.acquireRelease(
                    Effect.sync(
                      () => new ort.Tensor("float32", data, [1, 3, size, size]),
                    ),
                    (tensor) => Effect.sync(() => tensor.dispose()),
                  );
                  return yield* Effect.tryPromise(() =>
                    model.run({ [inputName]: input }),
                  );
                }),
              ),
              (record) =>
                Effect.sync(() => {
                  for (const tensor of Object.values(record)) tensor.dispose();
                }),
            );

            const logits = outputs[outputName]?.data;
            if (!(logits instanceof Float32Array) || logits.length < plane)
              return yield* Effect.fail(new Error("BiRefNet returned no mask"));

            progress("compute:mask", 0, 1);
            // The model returns logits; a sigmoid turns them into opacity.
            const imageData = new ImageData(size, size);
            const maskData = imageData.data;
            for (let i = 0, p = 3; i < plane; i++, p += 4) {
              maskData[p] = 255 / (1 + Math.exp(-(logits[i] ?? 0)));
            }
            return imageData;
          }),
        );

        const maskCanvas = yield* acquireCanvas(size, size);
        const maskContext = maskCanvas.getContext("2d");
        if (!maskContext)
          return yield* Effect.fail(new Error("Canvas is unavailable"));
        maskContext.putImageData(mask, 0, 0);

        const result = yield* acquireCanvas(width, height);
        const context = result.getContext("2d");
        if (!context)
          return yield* Effect.fail(new Error("Canvas is unavailable"));
        context.imageSmoothingQuality = "high";
        context.drawImage(maskCanvas, 0, 0, width, height);
        context.globalCompositeOperation = "source-in";
        context.drawImage(bitmap, 0, 0);

        progress("compute:encode", 0, 1);
        return yield* Effect.tryPromise(() =>
          result.convertToBlob({ type: "image/png" }),
        );
      }),
    ),
  );
}

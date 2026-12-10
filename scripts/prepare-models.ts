import { mkdir, rename } from "node:fs/promises";
import { resolve } from "node:path";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import {
  imglyRuntimeKeys,
  Manifest,
  models,
  webgpuModel,
  webgpuRuntimeKeys,
  webgpuRuntimeVersion,
  type Resource,
} from "../src/model-catalog";
import { rewriteForWebGpu } from "./webgpu-graph";

const version = "1.7.0";
const origin = `https://staticimgly.com/@imgly/background-removal-data/${version}/dist/`;
const directory = resolve(import.meta.dir, `../public/models/${version}`);
const downloads = resolve(import.meta.dir, "../.model-download");
const keys = [
  ...models
    .filter((model) => model.engine === "imgly")
    .map((model) => `/models/${model.id}`),
  ...imglyRuntimeKeys,
];

/** BiRefNet Lite FP16 (MIT), pinned to a revision and checksum. */
const birefnet = {
  url: "https://huggingface.co/onnx-community/BiRefNet_lite-ONNX/resolve/de15b22ba131738a16dff04aab8bdf8dc32e3ac1/onnx/model_fp16.onnx",
  size: 114_538_221,
  sha256: "d39b897ceb16ae654c1731f3dba0cf9b368d9cae74b5a57459b455cc8bfec402",
};
const ortDist = resolve(import.meta.dir, "../node_modules/ort-webgpu/dist");
const chunkSize = 4 * 1024 * 1024;

const digest = (bytes: ArrayBuffer | Uint8Array) =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

const retryPolicy = {
  times: 2,
  schedule: Schedule.exponential("500 millis"),
} as const;

/** Fetches a URL and reads its body, retrying transient network or stream errors. */
function fetchWithRetry<A>(
  url: string,
  read: (response: Response) => Promise<A>,
  timeout = 90_000,
) {
  return Effect.tryPromise(async () => {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok)
      throw new Error(`Asset request failed: HTTP ${response.status}`);
    return read(response);
  }).pipe(Effect.retry(retryPolicy));
}

async function writeAtomic(
  path: string,
  data: Uint8Array | ArrayBuffer | string,
) {
  await Bun.write(`${path}.partial`, data);
  await rename(`${path}.partial`, path);
}

/** Writes a chunk unless a valid copy is already there. */
async function writeChunk(name: string, bytes: Uint8Array) {
  const path = `${directory}/${name}`;
  const existing = Bun.file(path);
  if (
    (await existing.exists()) &&
    existing.size === bytes.byteLength &&
    digest(await existing.arrayBuffer()) === name
  )
    return;
  await writeAtomic(path, bytes);
}

/** Splits a local file into content-addressed chunks, like IMG.LY's assets. */
async function chunkResource(
  bytes: Uint8Array,
  mime: string,
): Promise<Resource> {
  const chunks: Resource["chunks"][number][] = [];
  for (let start = 0; start < bytes.byteLength; start += chunkSize) {
    const end = Math.min(start + chunkSize, bytes.byteLength);
    const part = bytes.subarray(start, end);
    const hash = digest(part);
    await writeChunk(hash, part);
    chunks.push({ name: hash, hash, offsets: [start, end] });
  }
  return { size: bytes.byteLength, mime, chunks };
}

const birefnetModel = Effect.gen(function* () {
  yield* Effect.tryPromise(() => mkdir(downloads, { recursive: true }));
  const path = `${downloads}/birefnet_lite_fp16.onnx`;
  const cached = Bun.file(path);
  let bytes =
    (yield* Effect.tryPromise(() => cached.exists())) &&
    cached.size === birefnet.size
      ? new Uint8Array(yield* Effect.tryPromise(() => cached.arrayBuffer()))
      : null;
  if (!bytes || digest(bytes) !== birefnet.sha256) {
    const downloaded = new Uint8Array(
      yield* fetchWithRetry(
        birefnet.url,
        (response) => response.arrayBuffer(),
        15 * 60_000,
      ),
    );
    if (
      downloaded.byteLength !== birefnet.size ||
      digest(downloaded) !== birefnet.sha256
    )
      return yield* Effect.fail(new Error("BiRefNet model checksum mismatch"));
    yield* Effect.tryPromise(() => writeAtomic(path, downloaded));
    bytes = downloaded;
  }
  return rewriteForWebGpu(bytes);
});

const program = Effect.gen(function* () {
  yield* Effect.tryPromise(() => mkdir(directory, { recursive: true }));

  // IMG.LY's ISNet models and the ONNX Runtime files they use.
  const upstream: unknown = yield* fetchWithRetry(
    `${origin}resources.json`,
    (response) => response.json(),
  );
  const manifest = Schema.decodeUnknownSync(Manifest)(upstream);
  const selected: Record<string, Manifest[string]> = {};
  for (const key of keys) {
    const resource = manifest[key];
    if (!resource)
      return yield* Effect.fail(new Error(`Missing model resource: ${key}`));
    selected[key] = resource;
  }
  const chunks = [
    ...new Map(
      Object.values(selected)
        .flatMap((resource) => resource.chunks)
        .map((chunk) => [chunk.name, chunk]),
    ).values(),
  ];

  let completed = 0;
  yield* Effect.forEach(
    chunks,
    (chunk) =>
      Effect.gen(function* () {
        if (!/^[a-f0-9]{1,64}$/.test(chunk.name))
          return yield* Effect.fail(
            new Error("Invalid asset filename in upstream manifest"),
          );
        const size = chunk.offsets[1] - chunk.offsets[0];
        if (size > 25 * 1024 * 1024)
          return yield* Effect.fail(
            new Error("Model asset exceeds Cloudflare's file limit"),
          );
        const path = `${directory}/${chunk.name}`;
        const existing = Bun.file(path);
        const valid =
          (yield* Effect.tryPromise(() => existing.exists())) &&
          existing.size === size &&
          digest(yield* Effect.tryPromise(() => existing.arrayBuffer())) ===
            chunk.hash;
        if (!valid) {
          const bytes = yield* fetchWithRetry(`${origin}${chunk.name}`, (res) =>
            res.arrayBuffer(),
          );
          if (bytes.byteLength !== size)
            return yield* Effect.fail(
              new Error(`Incomplete model asset: ${chunk.name}`),
            );
          if (digest(bytes) !== chunk.hash)
            return yield* Effect.fail(
              new Error(`Model asset checksum mismatch: ${chunk.name}`),
            );
          yield* Effect.tryPromise(() => writeAtomic(path, bytes));
        }
        completed++;
      }),
    { concurrency: 4, discard: true },
  );

  // BiRefNet Lite, rewritten for WebGPU, and the ONNX Runtime build it runs on.
  const ortPackage: { version: string } = yield* Effect.tryPromise(() =>
    Bun.file(`${ortDist}/../package.json`).json(),
  );
  if (ortPackage.version !== webgpuRuntimeVersion)
    return yield* Effect.fail(
      new Error(
        `ort-webgpu is ${ortPackage.version}, expected ${webgpuRuntimeVersion}`,
      ),
    );

  const rewritten = yield* birefnetModel;
  const local: Record<string, Resource> = {
    [`/models/${webgpuModel}`]: yield* Effect.tryPromise(() =>
      chunkResource(rewritten, "application/octet-stream"),
    ),
    [webgpuRuntimeKeys.wasm]: yield* Effect.tryPromise(async () =>
      chunkResource(
        new Uint8Array(
          await Bun.file(
            `${ortDist}/ort-wasm-simd-threaded.asyncify.wasm`,
          ).arrayBuffer(),
        ),
        "application/wasm",
      ),
    ),
    [webgpuRuntimeKeys.mjs]: yield* Effect.tryPromise(async () =>
      chunkResource(
        new Uint8Array(
          await Bun.file(
            `${ortDist}/ort-wasm-simd-threaded.asyncify.mjs`,
          ).arrayBuffer(),
        ),
        "text/javascript",
      ),
    ),
  };
  completed += Object.values(local).reduce(
    (sum, resource) => sum + resource.chunks.length,
    0,
  );

  const prepared = { ...local, ...selected };
  yield* Effect.tryPromise(() =>
    writeAtomic(
      `${directory}/resources.json`,
      `${JSON.stringify(prepared, null, 2)}\n`,
    ),
  );
  console.info(
    `Prepared ${completed} model/runtime chunks (${(Object.values(prepared).reduce((sum, item) => sum + item.size, 0) / 1024 / 1024).toFixed(1)} MiB).`,
  );
});

await Effect.runPromise(program);

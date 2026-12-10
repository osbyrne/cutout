import * as Schema from "effect/Schema";

export const modelPath = "/models/1.7.0/";
export const modelCacheName = "cutout-model-1.7.0-fp16";
export const ModelId = Schema.Literals([
  "birefnet_lite_fp16",
  "isnet_fp16",
  "isnet_quint8",
  "isnet",
]);
export type ModelId = typeof ModelId.Type;

/**
 * `imgly` models run through @imgly/background-removal on the CPU. `webgpu`
 * models run through Cutout's own ONNX Runtime WebGPU pipeline.
 */
export type Engine = "imgly" | "webgpu";

export const models = [
  {
    id: "birefnet_lite_fp16",
    name: "BiRefNet Lite",
    description: "Best quality",
    engine: "webgpu",
  },
  {
    id: "isnet_fp16",
    name: "ISNet FP16",
    description: "Balanced",
    engine: "imgly",
  },
  {
    id: "isnet_quint8",
    name: "ISNet INT8",
    description: "Smallest download",
    engine: "imgly",
  },
  {
    id: "isnet",
    name: "ISNet FP32",
    description: "Full precision",
    engine: "imgly",
  },
] satisfies {
  id: ModelId;
  name: string;
  description: string;
  engine: Engine;
}[];

/** Used when the browser can't run the WebGPU model. */
export const fallbackModel = "isnet_fp16" satisfies ModelId;
export const webgpuModel = "birefnet_lite_fp16" satisfies ModelId;

export const engineOf = (id: ModelId): Engine =>
  models.find((model) => model.id === id)?.engine ?? "imgly";

/** ONNX Runtime 1.21 files used by @imgly/background-removal. */
export const imglyRuntimeKeys = [
  "/onnxruntime-web/ort-wasm-simd-threaded.wasm",
  "/onnxruntime-web/ort-wasm-simd-threaded.mjs",
];

/** Must match the `ort-webgpu` dependency in package.json. */
export const webgpuRuntimeVersion = "1.31.1";
export const webgpuRuntimeKeys = {
  wasm: `/onnxruntime-web-${webgpuRuntimeVersion}/ort-wasm-simd-threaded.asyncify.wasm`,
  mjs: `/onnxruntime-web-${webgpuRuntimeVersion}/ort-wasm-simd-threaded.asyncify.mjs`,
};

/** BiRefNet's input size. The mask is scaled back to the original image. */
export const webgpuInputSize = 1024;
/**
 * BiRefNet Lite's largest intermediate tensor in FP16, in bytes: a 7 × 7
 * deformable convolution's samples, [1, 64, 49, 256, 256]. The GPU must allow
 * storage buffers at least this large.
 */
export const webgpuLargestBuffer = 64 * 49 * 256 * 256 * 2;

export const runtimeKeysFor = (id: ModelId) =>
  engineOf(id) === "webgpu"
    ? [webgpuRuntimeKeys.wasm, webgpuRuntimeKeys.mjs]
    : imglyRuntimeKeys;

/** Cache-busting key for resources.json when the catalog or runtime changes. */
export const catalogVersion = `birefnet-${webgpuRuntimeVersion}`;

/** Every manifest key this build expects in resources.json. */
export const requiredManifestKeys = [
  ...new Set([
    ...models.map(({ id }) => `/models/${id}`),
    ...imglyRuntimeKeys,
    webgpuRuntimeKeys.wasm,
    webgpuRuntimeKeys.mjs,
  ]),
];

export const isWebGpuModel = (id: ModelId): id is typeof webgpuModel =>
  id === webgpuModel;

export const Resource = Schema.Struct({
  size: Schema.Number,
  mime: Schema.String,
  chunks: Schema.Array(
    Schema.Struct({
      name: Schema.String.check(Schema.isPattern(/^[a-f0-9]{1,64}$/)),
      hash: Schema.String,
      offsets: Schema.Tuple([Schema.Number, Schema.Number]),
    }),
  ),
});
export type Resource = typeof Resource.Type;
export const Manifest = Schema.Record(Schema.String, Resource);
export type Manifest = typeof Manifest.Type;

export function modelResources(manifest: Manifest, id: ModelId) {
  return [`/models/${id}`, ...runtimeKeysFor(id)].map((key) => {
    const resource = manifest[key];
    if (!resource)
      throw new Error(
        "Model details are unavailable. Reconnect and try again.",
      );
    return resource;
  });
}

import { Schema } from "effect";

export const modelPath = "/models/1.7.0/";
export const modelCacheName = "cutout-model-1.7.0-fp16";
export const ModelId = Schema.Literals(["isnet_fp16", "isnet_quint8", "isnet"]);
export type ModelId = typeof ModelId.Type;

export const models = [
  { id: "isnet_fp16", name: "ISNet FP16", description: "Balanced" },
  { id: "isnet_quint8", name: "ISNet INT8", description: "Smallest download" },
  { id: "isnet", name: "ISNet FP32", description: "Full precision" },
] satisfies { id: ModelId; name: string; description: string }[];

export const runtimeKeys = [
  "/onnxruntime-web/ort-wasm-simd-threaded.wasm",
  "/onnxruntime-web/ort-wasm-simd-threaded.mjs",
];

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
export const Manifest = Schema.Record(Schema.String, Resource);
export type Manifest = typeof Manifest.Type;

export function modelResources(manifest: Manifest, id: ModelId) {
  return [`/models/${id}`, ...runtimeKeys].map((key) => {
    const resource = manifest[key];
    if (!resource)
      throw new Error(
        "Model details are unavailable. Reconnect and try again.",
      );
    return resource;
  });
}

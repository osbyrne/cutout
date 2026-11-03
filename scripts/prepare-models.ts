import { mkdir, rename } from "node:fs/promises";
import { resolve } from "node:path";
import { Schema } from "effect";

const version = "1.7.0";
const origin = `https://staticimgly.com/@imgly/background-removal-data/${version}/dist/`;
const directory = resolve(import.meta.dir, `../public/models/${version}`);
const Resource = Schema.Struct({
  size: Schema.Number,
  mime: Schema.String,
  chunks: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      hash: Schema.String,
      offsets: Schema.Tuple([Schema.Number, Schema.Number]),
    }),
  ),
});
const Manifest = Schema.Record(Schema.String, Resource);
const keys = [
  "/models/isnet_fp16",
  "/onnxruntime-web/ort-wasm-simd-threaded.wasm",
  "/onnxruntime-web/ort-wasm-simd-threaded.mjs",
];

async function fetchChecked(url: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(90_000),
      });
      if (!response.ok)
        throw new Error(`Asset request failed: HTTP ${response.status}`);
      return response;
    } catch (error) {
      if (attempt === 2) throw error;
    }
  }
}

await mkdir(directory, { recursive: true });
const upstream: unknown = await (
  await fetchChecked(`${origin}resources.json`)
).json();
const manifest = Schema.decodeUnknownSync(Manifest)(upstream);
const selected: Record<string, typeof Resource.Type> = {};
for (const key of keys) {
  const resource = manifest[key];
  if (!resource) throw new Error(`Missing model resource: ${key}`);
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
await Promise.all(
  Array.from({ length: 4 }, async (_, worker) => {
    for (let index = worker; index < chunks.length; index += 4) {
      const chunk = chunks[index];
      if (!chunk || !/^[a-f0-9]{1,64}$/.test(chunk.name))
        throw new Error("Invalid asset filename in upstream manifest");
      const size = chunk.offsets[1] - chunk.offsets[0];
      if (size > 25 * 1024 * 1024)
        throw new Error("Model asset exceeds Cloudflare's file limit");
      const path = `${directory}/${chunk.name}`;
      const existing = Bun.file(path);
      const digest = (bytes: ArrayBuffer) =>
        new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
      if (
        !(await existing.exists()) ||
        existing.size !== size ||
        digest(await existing.arrayBuffer()) !== chunk.hash
      ) {
        const bytes = await (
          await fetchChecked(`${origin}${chunk.name}`)
        ).arrayBuffer();
        if (bytes.byteLength !== size)
          throw new Error(`Incomplete model asset: ${chunk.name}`);
        if (digest(bytes) !== chunk.hash)
          throw new Error(`Model asset checksum mismatch: ${chunk.name}`);
        await Bun.write(`${path}.partial`, bytes);
        await rename(`${path}.partial`, path);
      }
      completed++;
    }
  }),
);
await Bun.write(
  `${directory}/resources.json`,
  `${JSON.stringify(selected, null, 2)}\n`,
);
console.info(
  `Prepared ${completed} model/runtime chunks (${(Object.values(selected).reduce((sum, item) => sum + item.size, 0) / 1024 / 1024).toFixed(1)} MiB).`,
);

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { webgpuLargestBuffer } from "./model-catalog";

type Adapter = {
  features: { has: (feature: string) => boolean };
  limits: { maxBufferSize: number; maxStorageBufferBindingSize: number };
};
type Gpu = {
  requestAdapter: (options?: {
    powerPreference?: "high-performance" | "low-power";
  }) => Promise<Adapter | null>;
};

/**
 * Whether this browser can run BiRefNet on WebGPU: it needs FP16 shaders and
 * storage buffers large enough for the model's biggest tensor. Uploads wait
 * for this check, so a browser that never answers counts as unsupported.
 */
export const supportsWebGpuModelEffect = (
  timeout = 3_000,
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const gpu = (navigator as Navigator & { gpu?: Gpu }).gpu;
    if (!gpu) return false;
    const adapter = yield* Effect.tryPromise({
      try: () => gpu.requestAdapter({ powerPreference: "high-performance" }),
      catch: () => null,
    }).pipe(
      Effect.timeoutOption(timeout),
      Effect.map((result) => Option.getOrNull(result)),
      Effect.catch(() => Effect.succeed(null)),
    );
    return Boolean(
      adapter &&
      adapter.features.has("shader-f16") &&
      adapter.limits.maxBufferSize >= webgpuLargestBuffer &&
      adapter.limits.maxStorageBufferBindingSize >= webgpuLargestBuffer,
    );
  });

export const supportsWebGpuModel = (timeout = 3_000): Promise<boolean> =>
  Effect.runPromise(supportsWebGpuModelEffect(timeout));

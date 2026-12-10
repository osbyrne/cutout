import * as Schema from "effect/Schema";
import { isWebGpuModel } from "./model-catalog";
import { RemovalRequest, type RemovalResponse } from "./protocol";

const send = (message: RemovalResponse) => self.postMessage(message);
const benchId =
  import.meta.env.VITE_BENCH === "1"
    ? Math.random().toString(36).slice(2, 8)
    : "";

self.onmessage = async (event: MessageEvent<unknown>) => {
  if (!Schema.is(RemovalRequest)(event.data)) {
    send({
      kind: "failed",
      message:
        "The image could not be sent to the background remover. Please try again.",
    });
    return;
  }
  if (import.meta.env.VITE_BENCH === "1") {
    // Benchmark builds can limit ONNX Runtime's threads, which it reads from
    // navigator.hardwareConcurrency when the session is created.
    const threads = Number(Reflect.get(Object(event.data), "threads"));
    if (threads)
      Object.defineProperty(navigator, "hardwareConcurrency", {
        value: threads,
        configurable: true,
      });
  }
  const progress = (key: string, current: number, total: number) => {
    if (import.meta.env.VITE_BENCH === "1" && key.startsWith("compute:"))
      console.log(
        "cutout.bench.stage",
        benchId,
        key,
        current,
        performance.now(),
      );
    send({ kind: "progress", key, current, total });
  };
  const { model } = event.data;
  const webgpu = isWebGpuModel(model);
  try {
    const image = webgpu
      ? await (
          await import("./birefnet")
        ).removeBackground(event.data.image, progress)
      : await (
          await import("@imgly/background-removal")
        ).removeBackground(event.data.image, {
          publicPath: event.data.publicPath,
          model,
          device: "cpu",
          proxyToWorker: false,
          fetchArgs: { cache: "no-store" },
          output: { format: "image/png", quality: 1 },
          progress,
        });
    send({ kind: "complete", image });
  } catch (error) {
    console.error("cutout.removal_failed", {
      reason:
        error instanceof Error ? error.message : "Unknown inference error",
    });
    send({
      kind: "failed",
      message: webgpu
        ? "BiRefNet couldn’t run on this device’s graphics. Choose an ISNet model in the Model menu and try again. Your picture is still on this device."
        : "Background removal couldn’t finish. Check your connection for the first model download, or try a smaller image. Your picture is still on this device.",
    });
  }
};

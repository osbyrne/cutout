import { removeBackground } from "@imgly/background-removal";
import { Schema } from "effect";
import { RemovalRequest, type RemovalResponse } from "./protocol";

const send = (message: RemovalResponse) => self.postMessage(message);

self.onmessage = async (event: MessageEvent<unknown>) => {
  if (!Schema.is(RemovalRequest)(event.data)) {
    send({
      kind: "failed",
      message:
        "The image could not be sent to the background remover. Please try again.",
    });
    return;
  }
  try {
    const image = await removeBackground(event.data.image, {
      publicPath: event.data.publicPath,
      model: event.data.model,
      device: "cpu",
      proxyToWorker: false,
      fetchArgs: { cache: "no-store" },
      output: { format: "image/png", quality: 1 },
      progress: (key, current, total) =>
        send({ kind: "progress", key, current, total }),
    });
    send({ kind: "complete", image });
  } catch (error) {
    console.error("cutout.removal_failed", {
      reason:
        error instanceof Error ? error.message : "Unknown inference error",
    });
    send({
      kind: "failed",
      message:
        "Background removal couldn’t finish. Check your connection for the first model download, or try a smaller image. Your picture is still on this device.",
    });
  }
};

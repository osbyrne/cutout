import { Effect, Schema } from "effect";
import { RemovalResponse, type RemovalRequest } from "./protocol";
import { modelPath, type ModelId } from "./model-catalog";

export type ImageSource = {
  file: File;
  width: number;
  height: number;
  url: string;
};

export type Workspace =
  | { kind: "empty" }
  | { kind: "reading" }
  | {
      kind: "processing";
      source: ImageSource;
      detail: string;
      progress: number | null;
    }
  | { kind: "ready"; source: ImageSource; image: Blob; url: string }
  | { kind: "failed"; source: ImageSource; message: string };

export const readImage = (file: File) =>
  Effect.tryPromise({
    try: async (signal) => {
      if (
        !["image/jpeg", "image/png", "image/webp", "image/avif"].includes(
          file.type,
        )
      ) {
        throw new Error(
          "Choose a JPG, PNG, WebP, or AVIF image. Other formats aren’t supported yet.",
        );
      }
      if (file.size > 20 * 1024 * 1024)
        throw new Error(
          "This file is over 20 MB. Choose a smaller image and try again.",
        );
      let bitmap: ImageBitmap;
      try {
        bitmap = await createImageBitmap(file);
      } catch {
        throw new Error(
          "This image couldn’t be opened. Try exporting it as a JPG or PNG first.",
        );
      }
      const { width, height } = bitmap;
      bitmap.close();
      signal.throwIfAborted();
      if (width * height > 16_000_000)
        throw new Error(
          "This image is over 16 megapixels. Resize it before trying again.",
        );
      return {
        file,
        width,
        height,
        url: URL.createObjectURL(file),
      } satisfies ImageSource;
    },
    catch: (error) =>
      error instanceof Error
        ? error.message
        : "This image couldn’t be opened. Try another picture.",
  });

export function removeImage(
  source: ImageSource,
  model: ModelId,
  onProgress: (message: Extract<RemovalResponse, { kind: "progress" }>) => void,
) {
  return Effect.tryPromise({
    try: (signal) =>
      new Promise<Blob>((resolve, reject) => {
        const worker = new Worker(
          new URL("./removal.worker.ts", import.meta.url),
          { type: "module" },
        );
        const finish = () => {
          signal.removeEventListener("abort", abort);
          worker.terminate();
        };
        const abort = () => {
          finish();
          reject(new DOMException("Cancelled", "AbortError"));
        };
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) {
          abort();
          return;
        }
        worker.onmessage = (event: MessageEvent<unknown>) => {
          const message = event.data;
          if (!Schema.is(RemovalResponse)(message)) {
            finish();
            reject(
              new Error(
                "The background remover returned an unreadable result. Please try again.",
              ),
            );
            return;
          }
          switch (message.kind) {
            case "progress":
              onProgress(message);
              break;
            case "complete":
              finish();
              resolve(message.image);
              break;
            case "failed":
              finish();
              reject(new Error(message.message));
              break;
          }
        };
        worker.onerror = () => {
          finish();
          reject(
            new Error(
              "The background remover couldn’t start in this browser. Try updating your browser or using a smaller image.",
            ),
          );
        };
        worker.postMessage({
          image: source.file,
          publicPath: new URL(modelPath, location.origin).href,
          model,
        } satisfies RemovalRequest);
      }),
    catch: (error) =>
      error instanceof Error
        ? error.message
        : "Background removal failed. Please try again.",
  });
}

export function outputFilename(name: string) {
  return `${name.replace(/\.[^.]+$/, "") || "image"}-cutout.png`;
}

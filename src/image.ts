import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { RemovalResponse, type RemovalRequest } from "./protocol";
import { modelPath, type ModelId } from "./model-catalog";

export class ImageError extends Data.TaggedError("ImageError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class RemovalError extends Data.TaggedError("RemovalError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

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

const imageTypes: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  avif: "image/avif",
};
const supportedTypes = new Set(Object.values(imageTypes));

/**
 * Returns the file as a supported image, or null. Files with an empty MIME
 * type (common for some folder selections) are recognized by extension.
 * Hidden files, such as macOS `._photo.jpg` metadata, are ignored.
 */
export function asSupportedImage(file: File): File | null {
  if (file.name.startsWith(".")) return null;
  if (supportedTypes.has(file.type)) return file;
  if (file.type) return null;
  const type = imageTypes[file.name.split(".").pop()?.toLowerCase() ?? ""];
  return type
    ? new File([file], file.name, { type, lastModified: file.lastModified })
    : null;
}

/** Validates an image and reads its dimensions without keeping it decoded. */
export async function probeImage(file: File, signal?: AbortSignal) {
  if (!supportedTypes.has(file.type)) {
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
  signal?.throwIfAborted();
  if (width * height > 16_000_000)
    throw new Error(
      "This image is over 16 megapixels. Resize it before trying again.",
    );
  return { width, height };
}

export const readImage = (file: File): Effect.Effect<ImageSource, ImageError> =>
  Effect.tryPromise({
    try: async (signal) => {
      const { width, height } = await probeImage(file, signal);
      return {
        file,
        width,
        height,
        url: URL.createObjectURL(file),
      } satisfies ImageSource;
    },
    catch: (cause) =>
      new ImageError({
        message:
          cause instanceof Error
            ? cause.message
            : "This image couldn’t be opened. Try another picture.",
        cause,
      }),
  });

type ProgressMessage = Extract<RemovalResponse, { kind: "progress" }>;

export type Remover = {
  /** Whether the worker can accept another image. */
  readonly alive: () => boolean;
  run: (
    image: Blob,
    model: ModelId,
    signal: AbortSignal,
    onProgress?: (message: ProgressMessage) => void,
  ) => Promise<Blob>;
  /** Stops the worker and releases its inference session. */
  terminate: () => void;
};

/**
 * Starts a removal worker that processes one image at a time. The worker keeps
 * its inference session between images until it is terminated, so a batch
 * loads the model once per worker.
 */
export function createRemover(): Remover {
  const worker = new Worker(new URL("./removal.worker.ts", import.meta.url), {
    type: "module",
  });
  let alive = true;
  let job: {
    resolve: (image: Blob) => void;
    reject: (error: Error) => void;
    onProgress?: (message: ProgressMessage) => void;
  } | null = null;

  const terminate = () => {
    alive = false;
    worker.terminate();
  };
  const settle = () => {
    const current = job;
    job = null;
    return current;
  };

  worker.onmessage = (event: MessageEvent<unknown>) => {
    const message = event.data;
    if (!job) return;
    if (!Schema.is(RemovalResponse)(message)) {
      terminate();
      settle()?.reject(
        new Error(
          "The background remover returned an unreadable result. Please try again.",
        ),
      );
      return;
    }
    switch (message.kind) {
      case "progress":
        job.onProgress?.(message);
        break;
      case "complete":
        settle()?.resolve(message.image);
        break;
      case "failed":
        settle()?.reject(new Error(message.message));
        break;
    }
  };
  worker.onerror = () => {
    terminate();
    settle()?.reject(
      new Error(
        "The background remover couldn’t start in this browser. Try updating your browser or using a smaller image.",
      ),
    );
  };

  return {
    alive: () => alive,
    terminate,
    run: (image, model, signal, onProgress) =>
      new Promise<Blob>((resolve, reject) => {
        if (!alive || job) {
          reject(
            new Error("The background remover stopped. Please try again."),
          );
          return;
        }
        const abort = () => {
          job = null;
          terminate();
          reject(new DOMException("Cancelled", "AbortError"));
        };
        if (signal.aborted) {
          abort();
          return;
        }
        signal.addEventListener("abort", abort, { once: true });
        const done = () => signal.removeEventListener("abort", abort);
        job = {
          resolve: (result) => {
            done();
            resolve(result);
          },
          reject: (error) => {
            done();
            reject(error);
          },
          onProgress,
        };
        const request: RemovalRequest = {
          image,
          publicPath: new URL(modelPath, location.origin).href,
          model,
        };
        worker.postMessage(
          import.meta.env.VITE_BENCH === "1"
            ? {
                ...request,
                threads: Number(localStorage.getItem("bench-threads")) || 0,
              }
            : request,
        );
      }),
  };
}

export function removeImage(
  source: ImageSource,
  model: ModelId,
  onProgress: (message: ProgressMessage) => void,
): Effect.Effect<Blob, RemovalError> {
  return Effect.scoped(
    Effect.gen(function* () {
      const remover = yield* Effect.acquireRelease(
        Effect.sync(() => createRemover()),
        (worker) => Effect.sync(() => worker.terminate()),
      );
      return yield* Effect.tryPromise({
        try: (signal) => remover.run(source.file, model, signal, onProgress),
        catch: (cause) =>
          new RemovalError({
            message:
              cause instanceof Error
                ? cause.message
                : "Background removal failed. Please try again.",
            cause,
          }),
      });
    }),
  );
}

export function outputFilename(name: string) {
  return `${name.replace(/\.[^.]+$/, "") || "image"}-cutout.png`;
}

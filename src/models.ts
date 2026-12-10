import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  catalogVersion,
  Manifest,
  modelCacheName,
  modelPath,
  modelResources,
  models,
  requiredManifestKeys,
  runtimeKeysFor,
  type ModelId,
} from "./model-catalog";

export class ModelError extends Data.TaggedError("ModelError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export const assetUrl = (name: string) =>
  new URL(`${modelPath}${name}`, location.origin).href;

const decodeManifest = Schema.decodeUnknownOption(Manifest);

const hasCompleteCatalog = (manifest: Manifest) =>
  requiredManifestKeys.every((key) => key in manifest);

const hasModelInManifest = (manifest: Manifest, id: ModelId) =>
  [`/models/${id}`, ...runtimeKeysFor(id)].every((key) => key in manifest);

export const readManifestEffect: Effect.Effect<Manifest, ModelError> =
  Effect.gen(function* () {
    const cache = yield* Effect.tryPromise({
      try: () => caches.open(modelCacheName),
      catch: (cause) =>
        new ModelError({
          message:
            "Model storage is unavailable in this browser. Check your browser settings and try again.",
          cause,
        }),
    });
    const url = assetUrl("resources.json");
    const previous = yield* Effect.tryPromise({
      try: async () => {
        const stored = await cache.match(url);
        if (!stored) return null;
        return Option.getOrNull(decodeManifest(await stored.json()));
      },
      catch: () => null,
    }).pipe(Effect.catch(() => Effect.succeed(null)));

    if (previous && hasCompleteCatalog(previous)) return previous;

    const fetched = yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(`${url}?catalog=${catalogVersion}`, {
          signal,
          cache: "no-store",
        });
        if (!response.ok)
          throw new Error(
            "Model details could not be downloaded. Check your connection and try again.",
          );
        const text = await response.text();
        const parsed = decodeManifest(JSON.parse(text));
        if (Option.isNone(parsed))
          throw new Error(
            "Model details are unreadable. Refresh the page and try again.",
          );
        await cache.put(
          url,
          new Response(text, {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
        return parsed.value;
      },
      catch: (cause) =>
        new ModelError({
          message:
            cause instanceof Error
              ? cause.message
              : "Model details could not be downloaded. Check your connection and try again.",
          cause,
        }),
    }).pipe(
      Effect.catch((error) =>
        previous ? Effect.succeed(previous) : Effect.fail(error),
      ),
    );
    return fetched;
  });

export const readManifest = (): Promise<Manifest> =>
  Effect.runPromise(readManifestEffect);

export const downloadedModelsEffect = Effect.fnUntraced(function* (
  manifest: Manifest,
) {
  const cache = yield* Effect.tryPromise({
    try: () => caches.open(modelCacheName),
    catch: (cause) =>
      new ModelError({
        message: "Downloads couldn’t be checked. Reconnect and try again.",
        cause,
      }),
  });
  const stored = new Set(
    (yield* Effect.tryPromise({
      try: () => cache.keys(),
      catch: (cause) =>
        new ModelError({
          message: "Downloads couldn’t be checked. Reconnect and try again.",
          cause,
        }),
    })).map((request) => request.url),
  );
  return models
    .filter(
      ({ id }) =>
        hasModelInManifest(manifest, id) &&
        modelResources(manifest, id).every((resource) =>
          resource.chunks.every((chunk) => stored.has(assetUrl(chunk.name))),
        ),
    )
    .map(({ id }) => id);
});

export const downloadedModels = (manifest: Manifest): Promise<ModelId[]> =>
  Effect.runPromise(downloadedModelsEffect(manifest));

export async function removeModel(manifest: Manifest, id: ModelId) {
  const cache = await caches.open(modelCacheName);
  const remaining = (await downloadedModels(manifest)).filter(
    (other) => other !== id,
  );
  const keep = new Set(
    remaining.flatMap((other) =>
      hasModelInManifest(manifest, other)
        ? modelResources(manifest, other).flatMap((resource) =>
            resource.chunks.map((chunk) => chunk.name),
          )
        : [],
    ),
  );
  const removable = [`/models/${id}`, ...runtimeKeysFor(id)].flatMap(
    (key) => manifest[key]?.chunks ?? [],
  );
  const seen = new Set<string>();
  for (const chunk of removable) {
    if (seen.has(chunk.name) || keep.has(chunk.name)) continue;
    seen.add(chunk.name);
    await cache.delete(assetUrl(chunk.name));
  }
}

export const downloadModelEffect = Effect.fnUntraced(function* (
  manifest: Manifest,
  id: ModelId,
  onProgress: (percent: number) => void,
) {
  const cache = yield* Effect.tryPromise({
    try: () => caches.open(modelCacheName),
    catch: (cause) =>
      new ModelError({
        message:
          "The model download failed. Check your connection and try again.",
        cause,
      }),
  });
  const resources = yield* Effect.try({
    try: () => modelResources(manifest, id),
    catch: (cause) =>
      new ModelError({
        message:
          cause instanceof Error
            ? cause.message
            : "Model details are unavailable. Reconnect and try again.",
        cause,
      }),
  });
  const chunks = [
    ...new Map(
      resources.flatMap((resource) =>
        resource.chunks.map(
          (chunk) => [chunk.name, { chunk, mime: resource.mime }] as const,
        ),
      ),
    ).values(),
  ];
  const total = chunks.reduce(
    (sum, { chunk }) => sum + chunk.offsets[1] - chunk.offsets[0],
    0,
  );
  let completed = 0;

  yield* Effect.forEach(
    chunks,
    ({ chunk, mime }) =>
      Effect.tryPromise({
        try: async (signal) => {
          signal.throwIfAborted();
          const url = assetUrl(chunk.name);
          const size = chunk.offsets[1] - chunk.offsets[0];
          if (!(await cache.match(url))) {
            const response = await fetch(`${url}?download=1`, {
              signal,
              cache: "no-store",
            }).catch(() => {
              signal.throwIfAborted();
              throw new Error(
                "The model download failed. Check your connection and try again.",
              );
            });
            if (!response.ok)
              throw new Error(
                "The model download failed. Check your connection and try again.",
              );
            const bytes = await response.arrayBuffer();
            const hash = Array.from(
              new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
              (byte) => byte.toString(16).padStart(2, "0"),
            ).join("");
            if (bytes.byteLength !== size || hash !== chunk.hash) {
              await cache.delete(url);
              throw new Error(
                "The model download was incomplete. Please try again.",
              );
            }
            signal.throwIfAborted();
            await cache.put(
              url,
              new Response(bytes, {
                status: 200,
                headers: {
                  "Content-Type": response.headers.get("Content-Type") ?? mime,
                },
              }),
            );
          }
          completed += size;
          onProgress(total > 0 ? Math.round((completed / total) * 100) : 100);
        },
        catch: (cause) =>
          new ModelError({
            message:
              cause instanceof Error
                ? cause.message
                : "The model download failed. Check your connection and try again.",
            cause,
          }),
      }),
    { concurrency: 4, discard: true },
  );
});

export async function downloadModel(
  manifest: Manifest,
  id: ModelId,
  signal: AbortSignal,
  onProgress: (percent: number) => void,
) {
  await Effect.runPromise(downloadModelEffect(manifest, id, onProgress), {
    signal,
  });
}

/** Waits briefly for the service worker so model downloads can be cached. */
const waitForServiceWorkerEffect: Effect.Effect<void> = Effect.callback<void>(
  (resume) => {
    if (
      !import.meta.env.PROD ||
      !("serviceWorker" in navigator) ||
      navigator.serviceWorker.controller
    ) {
      resume(Effect.void);
      return;
    }
    const finish = () => {
      navigator.serviceWorker.removeEventListener("controllerchange", finish);
      resume(Effect.void);
    };
    navigator.serviceWorker.addEventListener("controllerchange", finish, {
      once: true,
    });
    if (navigator.serviceWorker.controller) finish();
    return Effect.sync(() => {
      navigator.serviceWorker.removeEventListener("controllerchange", finish);
    });
  },
).pipe(Effect.timeoutOption("5 seconds"), Effect.asVoid);

/** Makes sure the model is cached on this device, downloading it if needed. */
export const ensureModelEffect = Effect.fnUntraced(function* (
  id: ModelId,
  onProgress: (percent: number) => void,
) {
  yield* waitForServiceWorkerEffect;
  const manifest = yield* readManifestEffect;
  if (!(yield* downloadedModelsEffect(manifest)).includes(id))
    yield* downloadModelEffect(manifest, id, onProgress);
  return manifest;
});

export async function ensureModel(
  id: ModelId,
  signal: AbortSignal,
  onProgress: (percent: number) => void,
): Promise<Manifest> {
  return Effect.runPromise(ensureModelEffect(id, onProgress), { signal });
}

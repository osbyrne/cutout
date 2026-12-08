import { Schema } from "effect";
import {
  Manifest,
  modelCacheName,
  modelPath,
  modelResources,
  models,
  type ModelId,
} from "./model-catalog";

const assetUrl = (name: string) =>
  new URL(`${modelPath}${name}`, location.origin).href;

export async function readManifest(): Promise<Manifest> {
  const cache = await caches.open(modelCacheName);
  const url = assetUrl("resources.json");
  const stored = await cache.match(url);
  const previous = stored
    ? Schema.decodeUnknownSync(Manifest)(await stored.json())
    : null;
  if (previous && models.every(({ id }) => previous[`/models/${id}`]))
    return previous;
  try {
    const response = await fetch(`${url}?catalog=all`);
    if (!response.ok)
      throw new Error(
        "Model details could not be downloaded. Check your connection and try again.",
      );
    const manifest = Schema.decodeUnknownSync(Manifest)(
      await response.clone().json(),
    );
    await cache.put(url, response);
    return manifest;
  } catch (error) {
    if (previous) return previous;
    throw error;
  }
}

export async function downloadedModels(manifest: Manifest): Promise<ModelId[]> {
  const cache = await caches.open(modelCacheName);
  const stored = new Set((await cache.keys()).map((request) => request.url));
  return models
    .filter(
      ({ id }) =>
        manifest[`/models/${id}`] &&
        modelResources(manifest, id).every((resource) =>
          resource.chunks.every((chunk) => stored.has(assetUrl(chunk.name))),
        ),
    )
    .map(({ id }) => id);
}

export async function removeModel(manifest: Manifest, id: ModelId) {
  const cache = await caches.open(modelCacheName);
  const keep = new Set(
    Object.entries(manifest)
      .filter(([key]) => key !== `/models/${id}`)
      .flatMap(([, resource]) => resource.chunks.map((chunk) => chunk.name)),
  );
  for (const chunk of manifest[`/models/${id}`]?.chunks ?? []) {
    if (!keep.has(chunk.name)) await cache.delete(assetUrl(chunk.name));
  }
}

export async function downloadModel(
  manifest: Manifest,
  id: ModelId,
  signal: AbortSignal,
  onProgress: (percent: number) => void,
) {
  const cache = await caches.open(modelCacheName);
  const chunks = [
    ...new Map(
      modelResources(manifest, id).flatMap((resource) =>
        resource.chunks.map(
          (chunk) => [chunk.name, chunk] satisfies [string, typeof chunk],
        ),
      ),
    ).values(),
  ];
  const total = chunks.reduce(
    (sum, chunk) => sum + chunk.offsets[1] - chunk.offsets[0],
    0,
  );
  let completed = 0;
  for (const chunk of chunks) {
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
      const bytes = await response.clone().arrayBuffer();
      const hash = Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
        (byte) => byte.toString(16).padStart(2, "0"),
      ).join("");
      if (bytes.byteLength !== size || hash !== chunk.hash) {
        await cache.delete(url);
        throw new Error("The model download was incomplete. Please try again.");
      }
      signal.throwIfAborted();
      await cache.put(url, response);
    }
    completed += size;
    onProgress(Math.round((completed / total) * 100));
  }
  signal.throwIfAborted();
}

/** Waits briefly for the service worker so model downloads can be cached. */
async function waitForServiceWorker(signal: AbortSignal) {
  if (
    !import.meta.env.PROD ||
    !("serviceWorker" in navigator) ||
    navigator.serviceWorker.controller
  )
    return;
  await new Promise<void>((resolve) => {
    const finish = () => {
      navigator.serviceWorker.removeEventListener("controllerchange", finish);
      signal.removeEventListener("abort", finish);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, 5_000);
    navigator.serviceWorker.addEventListener("controllerchange", finish, {
      once: true,
      signal,
    });
    signal.addEventListener("abort", finish, { once: true });
    if (navigator.serviceWorker.controller) finish();
  });
}

/** Makes sure the model is cached on this device, downloading it if needed. */
export async function ensureModel(
  id: ModelId,
  signal: AbortSignal,
  onProgress: (percent: number) => void,
): Promise<Manifest> {
  await waitForServiceWorker(signal);
  signal.throwIfAborted();
  const manifest = await readManifest();
  if (!(await downloadedModels(manifest)).includes(id))
    await downloadModel(manifest, id, signal, onProgress);
  return manifest;
}

# Architecture and behavior

## Processing

The Solid app accepts a clipboard image, file selection, or file drop. A single image opens in the editor. Several images, or a folder, start a batch (see below). Effect validates the file, decodes its dimensions, starts a dedicated Web Worker, and handles progress, cancellation, success, and failure.

The worker runs one of two engines and returns a PNG with alpha transparency. Both models see the picture resized to 1024 × 1024, then apply the resulting mask at the original image dimensions.

- **BiRefNet Lite** (FP16, 115 MB) is the default where the browser can run it. It runs on ONNX Runtime Web 1.31.1's WebGPU execution provider (`src/birefnet.ts`). The app checks for a WebGPU adapter with the `shader-f16` feature and storage buffers of at least 392 MiB, the model's largest tensor. Otherwise the option is disabled and marked **Needs WebGPU**. Its ONNX Runtime build loads from the model cache through blob URLs, with one WebAssembly thread, because the GPU does the work.
- **ISNet** runs through IMG.LY's library on ONNX Runtime 1.21's CPU WebAssembly backend. The menu offers FP16 (the default without WebGPU), INT8 for a smaller download, and FP32 for full precision. Fine hair, fabric, shadows, and low-contrast subjects can produce imperfect edges.

`bun run models:prepare` rewrites BiRefNet's graph without changing its results (`scripts/webgpu-graph.ts`). The rewritten graph gives identical logits on ONNX Runtime's CPU provider. As exported, the model can't run in a browser:

- Its `Sum` nodes have no WebGPU kernel. ONNX Runtime runs them on the CPU and copies the deformable convolutions' samples, up to 392 MiB each, into WebAssembly memory, which runs out of its 4 GiB. They become chains of `Add`.
- Its patch reshuffling uses `Concat` nodes with up to 1024 inputs and `Split` nodes with up to 32 outputs. Each tensor needs a storage buffer, and WebGPU only guarantees 8 per shader stage. They become trees of at most 7.

The model selection is stored only when the user chooses a model. A browser that can run BiRefNet starts on it unless the user chose another model. A stored BiRefNet choice falls back to ISNet FP16 in a browser without WebGPU.

In the editor, each image has its own worker. Canceling or replacing an image aborts its Effect, terminates the worker, and releases object URLs. A new image cannot receive a stale result from the previous job. The app releases the inference session after each job rather than retaining its memory between pictures.

The workspace is a discriminated union of empty, reading, processing, ready, and failed states. Worker messages are validated with Effect Schema at both ends.

## Batches

Choosing several images with **Upload image**, choosing a folder with **Upload folder**, or pasting or dropping several files or folders starts a batch. Folders are read recursively. Only JPEG, PNG, WebP, and AVIF files are kept, sorted by path. Hidden files, such as macOS `._` metadata files, are ignored. A folder that contains one image opens it in the editor.

`src/batch.ts` runs a three-stage pipeline:

1. **Validation** checks each file and reads its dimensions a few images ahead of the workers. Invalid images are marked skipped.
2. **Removal** runs in a pool of workers. Each worker keeps its inference session for the whole batch, so the model loads once per worker. A failed image restarts its worker.
3. **Saving** downloads each PNG as soon as it's ready, a short gap apart, then revokes its object URL so the browser can free it. Results aren't kept after downloading.

Memory decides how much runs at once. The budget is 40% of `navigator.deviceMemory` (Chromium reports up to 8 GB; other browsers are assumed to have 4 GB), between 768 MB and 3 GB. Each live worker reserves three times the model size plus 160 MB. Each in-flight image reserves about 20 bytes per pixel plus 32 MB, and each PNG stays reserved until its download starts. Extra workers start only when they fit. Images wait in order until they fit, and an image larger than the budget runs once no other image is in flight. The pool has at most 3 workers, and one per 3 CPU cores. BiRefNet uses a single worker: the GPU runs one image at a time, and each worker would hold its own GPU copy of the model. Every worker currently runs ONNX Runtime on all cores, so on an 8-core Apple M2 extra workers compete for the same cores and finish no sooner than one. [Benchmarks](benchmarks.md) show that splitting the cores between workers is about 20% faster there.

Cancelling stops the workers and returns unfinished images to the queue so the batch can resume. Failed images can be retried. Browsers may ask once to allow multiple downloads. Images with the same name in different subfolders are saved with their subfolder path in the filename.

## Privacy

Images remain in browser memory. Neither originals nor results are sent to Cloudflare or a third-party service. The app has no upload endpoint, analytics, account system, database, or persistent photo storage.

Cloudflare serves the application, sample image, models, and runtime as static assets. The first removal downloads approximately 143 MB of model and runtime data with BiRefNet Lite, or 100 MB with ISNet FP16. Downloads use the same origin as the website.

The service worker caches application files. The model manager checks chunk sizes and SHA-256 hashes before saving downloads in the model cache, which the service worker also uses for inference. The menu checks cached chunks to report complete downloads. A replacement removes the previous model only after the new download finishes. Removal preserves shared runtime files. The selected model ID is stored in local storage.

Neither cache stores user images or results. Copying writes the transparent PNG to the operating system clipboard. Downloading saves it wherever the browser normally saves downloads.

## Dependencies

| Dependency     | Version and purpose                                                                                                    |
| -------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Solid          | `solid-js` and `@solidjs/web` at `2.0.0-rc.20`. Solid 2 is a release candidate.                                        |
| Solid compiler | `@solidjs/vite-plugin` at `3.0.0-next.55`.                                                                             |
| Effect         | `effect` at `4.2.0` for processing, typed failures, cancellation, and boundary schemas.                                |
| HeroUI         | `@heroui/styles` at `3.2.7`. Its standalone CSS styles native Solid elements, with Tailwind 4 and custom theme tokens. |
| Removal        | `@imgly/background-removal` at `1.7.0`, ISNet FP16, INT8, and FP32 variants, and ONNX Runtime `1.21.0`.                |
| WebGPU removal | BiRefNet Lite FP16 from `onnx-community/BiRefNet_lite-ONNX`, on ONNX Runtime Web `1.31.1` (the `ort-webgpu` alias).    |
| Hosting        | Wrangler `4.152.0`, Cloudflare Workers Static Assets, and Cloudflare's Git integration.                                |
| Installation   | `vite-plugin-pwa` at `2.0.0` and Workbox.                                                                              |

The lockfile pins the full dependency tree. Solid 2 DOM rendering comes from `@solidjs/web`, and lifecycle setup uses Solid 2's `onSettled` API.

## Browser behavior

Use a current browser with module workers, WebAssembly SIMD, `createImageBitmap`, and `OffscreenCanvas`. BiRefNet also needs WebGPU with FP16 shaders, which current Chrome and Edge provide on most desktops. Cloudflare's response headers enable cross-origin isolation for threaded WebAssembly. Both the Vite preview and development server use the same isolation headers.

Clipboard buttons require HTTPS and browser permission. When clipboard reading is unavailable, direct keyboard paste still uses the browser's paste event. When copying is unavailable or denied, the download link remains available. Copying uses an already prepared PNG inside the click handler to preserve the browser's user gesture.

Installation is available through the browser's own menu.

The comparison slider supports keyboard and touch input. Background swatches affect the preview only. Copy and download always retain transparency.

## File limits

Cutout accepts JPEG, PNG, WebP, and AVIF files up to 20 MiB and 16 megapixels. It rejects other formats, corrupt files, and larger images with a visible explanation. Each output keeps the decoded original dimensions and uses a `-cutout.png` filename.

The editor shows one picture at a time. Choosing a new picture replaces the current one. Batches download results without opening the editor. Original filenames and dimensions are displayed locally and are not stored.

## Static hosting and offline use

The production worker serves `dist/`. Its `_headers` file enables cross-origin isolation and immutable caching for model assets. The models' largest chunk is 4 MiB, below Cloudflare's 25 MiB per-file limit. BiRefNet's 29 MB ONNX Runtime WebAssembly file is chunked the same way. Vite imports the runtime build that loads its WebAssembly externally, so the build doesn't copy that file into `dist/assets`.

The build includes the application, icons, sample, worker bundle, model chunks, and an install manifest. Model downloads are runtime-cached rather than downloaded during installation. The service worker claims the first client so the first successful removal can populate the model cache. An app update waits for the user to choose **Update app**.

There are no server secrets or runtime bindings. Cloudflare's Git integration owns production deployment and its credentials. GitHub Actions runs validation and needs no Cloudflare token. Cloudflare deployment runs independently of the GitHub checks. Wrangler's local OAuth credentials are not copied into the repository or CI.

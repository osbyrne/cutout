# Architecture and behavior

## Processing

The Solid app accepts a clipboard image, file selection, or file drop. Effect validates the file, decodes its dimensions, starts a dedicated Web Worker, and handles progress, cancellation, success, and failure.

The worker runs the selected IMG.LY ISNet model through ONNX Runtime's CPU WebAssembly backend. The menu offers FP16 by default, INT8 for a smaller download, and FP32 for full precision. It returns a PNG with alpha transparency. The model uses a reduced input internally, then applies the resulting mask at the original image dimensions. Fine hair, fabric, shadows, and low-contrast subjects can produce imperfect edges.

Each image has its own worker. Canceling or replacing an image aborts its Effect, terminates the worker, and releases object URLs. A new image cannot receive a stale result from the previous job. The app releases the inference session after each job rather than retaining its memory between pictures.

The workspace is a discriminated union of empty, reading, processing, ready, and failed states. Worker messages are validated with Effect Schema at both ends.

## Privacy

Images remain in browser memory. Neither originals nor results are sent to Cloudflare or a third-party service. The app has no upload endpoint, analytics, account system, database, or persistent photo storage.

Cloudflare serves the application, sample image, models, and runtime as static assets. The first removal downloads approximately 100 MB of model and runtime data with the default FP16 model. Downloads use the same origin as the website.

The service worker caches application files. The model manager checks chunk sizes and SHA-256 hashes before saving downloads in the model cache, which the service worker also uses for inference. The menu checks cached chunks to report complete downloads. A replacement removes the previous model only after the new download finishes. Removal preserves shared runtime files. The selected model ID is stored in local storage.

Neither cache stores user images or results. Copying writes the transparent PNG to the operating system clipboard. Downloading saves it wherever the browser normally saves downloads.

## Dependencies

| Dependency     | Version and purpose                                                                                                    |
| -------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Solid          | `solid-js` and `@solidjs/web` at `2.0.0-rc.20`. Solid 2 is a release candidate.                                        |
| Solid compiler | `@solidjs/vite-plugin` at `3.0.0-next.55`.                                                                             |
| Effect         | `effect` at `4.1.2` for processing, typed failures, cancellation, and boundary schemas.                                |
| HeroUI         | `@heroui/styles` at `3.2.7`. Its standalone CSS styles native Solid elements, with Tailwind 4 and custom theme tokens. |
| Removal        | `@imgly/background-removal` at `1.7.0`, ISNet FP16, INT8, and FP32 variants, and ONNX Runtime `1.21.0`.                |
| Hosting        | Wrangler `4.152.0`, Cloudflare Workers Static Assets, and Cloudflare's Git integration.                                |
| Installation   | `vite-plugin-pwa` at `2.0.0` and Workbox.                                                                              |

The lockfile pins the full dependency tree. Solid 2 DOM rendering comes from `@solidjs/web`, and lifecycle setup uses Solid 2's `onSettled` API.

## Browser behavior

Use a current browser with module workers, WebAssembly SIMD, `createImageBitmap`, and `OffscreenCanvas`. Cloudflare's response headers enable cross-origin isolation for threaded WebAssembly. Both the Vite preview and development server use the same isolation headers.

Clipboard buttons require HTTPS and browser permission. When clipboard reading is unavailable, direct keyboard paste still uses the browser's paste event. When copying is unavailable or denied, the download link remains available. Copying uses an already prepared PNG inside the click handler to preserve the browser's user gesture.

Installation is available through the browser's own menu.

The comparison slider supports keyboard and touch input. Background swatches affect the preview only. Copy and download always retain transparency.

## File limits

Cutout accepts JPEG, PNG, WebP, and AVIF files up to 20 MiB and 16 megapixels. It rejects other formats, corrupt files, and larger images with a visible explanation. Multiple pasted or dropped images process the first file and show a notice. Each output keeps the decoded original dimensions and uses a `-cutout.png` filename.

The app processes one picture at a time. Choosing a new picture replaces the current one. Original filenames and dimensions are displayed locally and are not stored.

## Static hosting and offline use

The production worker serves `dist/`. Its `_headers` file enables cross-origin isolation and immutable caching for model assets. The model's largest chunk is 4 MiB, below Cloudflare's 25 MiB per-file limit.

The build includes the application, icons, sample, worker bundle, model chunks, and an install manifest. Model downloads are runtime-cached rather than downloaded during installation. The service worker claims the first client so the first successful removal can populate the model cache. An app update waits for the user to choose **Update app**.

There are no server secrets or runtime bindings. Cloudflare's Git integration owns production deployment and its credentials. GitHub Actions runs validation and needs no Cloudflare token. Cloudflare deployment runs independently of the GitHub checks. Wrangler's local OAuth credentials are not copied into the repository or CI.

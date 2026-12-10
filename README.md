# Cutout

Paste or upload a picture, remove its background on your device, and copy or download a transparent PNG.

Cutout uses BiRefNet Lite on the GPU where the browser supports WebGPU with FP16 shaders, and ISNet on the CPU everywhere else. BiRefNet gives cleaner edges on hair, fur, and fine detail.

Upload several pictures or a whole folder to process them as a batch. Each transparent PNG downloads as soon as it's ready.

Cutout uses Solid 2, Effect 4, HeroUI CSS, Alchemy, and Cloudflare Workers Static Assets. GitHub Actions deploys pushes to `main` (and `trunk`) with Alchemy.

## Run locally

Use Bun 1.4.4 and Node.js 24 or newer.

```sh
bun install --frozen-lockfile
bun run dev
```

Open the local URL printed by Vite. Development and production builds prepare the models automatically. `bun run models:prepare` downloads IMG.LY's ISNet models and runtime, and a pinned BiRefNet Lite export from Hugging Face, into `public/models/1.7.0/`. It checks sizes and SHA-256 hashes and reuses valid downloads. It rewrites BiRefNet's graph so ONNX Runtime can run all of it on WebGPU (see `scripts/webgpu-graph.ts`), then splits BiRefNet and its ONNX Runtime build into 4 MiB chunks. The original BiRefNet download is kept in `.model-download/`. These files are ignored by Git.

## Check a production build

```sh
bun run check
bun run build
bunx playwright install chromium
bun run test
```

The tests run against the production preview. Playwright's default headless browser has no WebGPU, so most tests use ISNet. `tests/birefnet.spec.ts` runs BiRefNet in Chromium's full headless mode, and skips itself when the machine has no suitable GPU. The tests perform real background removal, check transparent and opaque pixels, preserve image dimensions, download a PNG, read back a copied image, paste from the clipboard, compare images, and process another image offline. They also cover batches of selected images and folders, file validation, paste events, file drops, cancellation, installation assets, a small screen, and automated accessibility checks.

Use `TEST_BASE_URL=https://your-worker.workers.dev bun run test` to check a deployed site. The file tests still read the sample from this checkout.

## Deploy from GitHub

The repository is [osbyrne/cutout](https://github.com/osbyrne/cutout). Infrastructure is defined with [Alchemy](https://alchemy.run) using Cloudflare remote state (`Cloudflare.state()`):

- `alchemy.run.ts` builds Cutout (`bun run build`) and deploys `dist/` as a Cloudflare Workers Static Assets Worker (`cutout` in the `prod` stage).
- `stacks/github.ts` mints a scoped Cloudflare Account API token and writes `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` to GitHub Actions secrets.
- `.github/workflows/deploy.yml` runs `bun alchemy deploy --stage prod --yes` automatically on pushes to `main` (and `trunk`).

### One-time CI credential bootstrap

Deploy the GitHub IaC stack once with a Cloudflare profile that can create Account API tokens (Cloudflare OAuth with `account_api_tokens:create`, or an API Key/Token) and GitHub auth (`gh-cli` or `GITHUB_TOKEN`):

```sh
GITHUB_TOKEN="$(gh auth token)" bun run deploy:github -- --profile osbyrne
```

Re-run `deploy:github` whenever you want to rotate the CI token or adjust its permissions.

### Deploy locally

With a default Alchemy Cloudflare profile configured, deploy a personal stage or production directly:

```sh
bun run deploy
bun run deploy:prod
```

## Install the app

Use your browser's installation menu to install the deployed HTTPS site. In Safari, choose **Add to Home Screen** on iPhone or iPad, or **File → Add to Dock** on Mac.

Use the **Model** menu below the editor to download a model for offline use. It shows which model is stored on this device. Choose another model and click **Download and replace** to switch, or click **Remove model** to free its storage. A replacement keeps the existing model until the download finishes. Your selection persists after a reload.

The first removal also downloads the selected model automatically. Later removals work offline while the app and model caches remain available. The browser can evict cached data when device storage is low. App updates wait for your approval so a reload does not discard a result unexpectedly.

## Performance

BiRefNet batches use one worker, since the GPU processes one image at a time. On an Apple M2, BiRefNet takes about 3.5 to 4.5 seconds per image.

ISNet batches can run several workers at once, sized to the device's memory and cores. Today every worker uses all of the CPU's cores. On an Apple M2, that setting is no faster than a single worker, while splitting the 8 cores between 4 workers processed about 20% more images per minute:

![Batch throughput by workers and threads on an Apple M2](docs/benchmarks/batch-throughput.svg)

Read the [benchmark method and findings](docs/benchmarks.md), or download the [raw results as CSV](bench/results/apple-m2-8c-8gb.csv). Run `bun run bench` to measure your own machine.

## Reference

Read [architecture and behavior](docs/architecture.md) for the processing flow, privacy boundary, file limits, browser requirements, and dependency versions.

## License and attribution

Cutout is licensed under [AGPL-3.0-or-later](LICENSE.md), matching the background removal library's open-source license. Third-party dependencies and the bundled sample retain their own licenses. See [third-party notices](public/THIRD_PARTY_NOTICES.md).

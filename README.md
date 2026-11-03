# Cutout

Paste or upload a picture, remove its background on your device, and copy or download a transparent PNG.

Cutout uses Solid 2, Effect 4, HeroUI CSS, and Cloudflare Workers Static Assets. GitHub Actions checks each change. Cloudflare's Git integration deploys pushes to `trunk`.

## Run locally

Use Bun 1.4.4 and Node.js 24 or newer.

```sh
bun install --frozen-lockfile
bun run dev
```

Open the local URL printed by Vite. Development and production builds prepare the model automatically. `bun run models:prepare` downloads the versioned model and runtime into `public/models/1.7.0/`. It checks chunk sizes and SHA-256 hashes and reuses valid downloads. These files are ignored by Git.

## Check a production build

```sh
bun run check
bun run build
bunx playwright install chromium
bun run test
```

The tests run against the production preview. They perform real background removal, check transparent and opaque pixels, preserve image dimensions, download a PNG, read back a copied image, paste from the clipboard, compare images, and process another image offline. They also cover file validation, paste events, file drops, cancellation, installation assets, a small screen, and automated accessibility checks.

Use `TEST_BASE_URL=https://your-worker.workers.dev bun run test` to check a deployed site. The file tests still read the sample from this checkout.

## Deploy from GitHub

The repository is [osbyrne/cutout](https://github.com/osbyrne/cutout). Its deployment branch is `trunk`.

The Worker is connected to GitHub through the Cloudflare dashboard. In **Workers & Pages → cutout → Settings → Builds**, use these settings:

- Repository: `osbyrne/cutout`
- Production branch: `trunk`
- Build command: `bun run build`
- Deploy command: `bunx wrangler deploy`

Push to `trunk`, then confirm that the build and deployment succeed in Cloudflare. Cloudflare manages its deployment credentials. No `CLOUDFLARE_API_TOKEN` secret is needed in GitHub Actions.

The GitHub **Check** workflow installs locked dependencies, checks formatting and TypeScript, builds the app, and runs browser tests. It runs independently of Cloudflare's deployment. Pull requests run the same checks without a production deployment.

To deploy from this machine with an existing Wrangler login, run:

```sh
bun run models:prepare
bun run deploy
```

For a different Cloudflare account, update `account_id` and choose an available Worker `name` in `wrangler.jsonc` before deploying.

## Install the app

Use your browser's installation menu to install the deployed HTTPS site. In Safari, choose **Add to Home Screen** on iPhone or iPad, or **File → Add to Dock** on Mac.

Use the **Model** menu below the editor to download a model for offline use. It shows which model is stored on this device. Choose another model and click **Download and replace** to switch, or click **Remove model** to free its storage. A replacement keeps the existing model until the download finishes. Your selection persists after a reload.

The first removal also downloads the selected model automatically. Later removals work offline while the app and model caches remain available. The browser can evict cached data when device storage is low. App updates wait for your approval so a reload does not discard a result unexpectedly.

## Reference

Read [architecture and behavior](docs/architecture.md) for the processing flow, privacy boundary, file limits, browser requirements, and dependency versions.

## License and attribution

Cutout is licensed under [AGPL-3.0-or-later](LICENSE.md), matching the background removal library's open-source license. Third-party dependencies and the bundled sample retain their own licenses. See [third-party notices](public/THIRD_PARTY_NOTICES.md).

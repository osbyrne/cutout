# Cutout

Paste or upload a picture, remove its background on your device, and copy or download a transparent PNG.

Cutout uses Solid 2, Effect 4, HeroUI CSS, and Cloudflare Workers Static Assets. GitHub Actions checks each change and deploys pushes to `trunk`.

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

1. Create a [Cloudflare API token](https://dash.cloudflare.com/profile/api-tokens) with **Account → Workers Scripts → Edit**, scoped to the account in `wrangler.jsonc`.
2. Add the token as the GitHub Actions secret `CLOUDFLARE_API_TOKEN` in [repository secrets](https://github.com/osbyrne/cutout/settings/secrets/actions).
3. Push to `trunk`, or run **Check and deploy** from [GitHub Actions](https://github.com/osbyrne/cutout/actions).
4. Confirm that the **Deploy production** step succeeds and open the URL printed by Wrangler.

The workflow installs locked dependencies, prepares the model, checks TypeScript, builds the app, and runs browser tests before deployment. Pull requests run the checks without deploying. Deployment jobs are serialized. No API token enters the client build.

To deploy from this machine with an existing Wrangler login, run:

```sh
bun run models:prepare
bun run deploy
```

For a different Cloudflare account, update `account_id` and choose an available Worker `name` in `wrangler.jsonc` before deploying.

## Install the app

Open the deployed HTTPS site and choose **Install app**. Chromium browsers provide an installation prompt when supported. The app shows browser-specific instructions when that prompt is unavailable.

Complete one removal while online to cache the model and app files. Later removals work offline while those caches remain available. The browser can evict cached data when device storage is low. App updates wait for your approval so a reload does not discard a result unexpectedly.

## Reference

Read [architecture and behavior](docs/architecture.md) for the processing flow, privacy boundary, file limits, browser requirements, and dependency versions.

## License and attribution

Cutout is licensed under [AGPL-3.0-or-later](LICENSE.md), matching the background removal library's open-source license. Third-party dependencies and the bundled sample retain their own licenses. See [third-party notices](public/THIRD_PARTY_NOTICES.md).

import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "cutout",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    const isProd = stage === "prod";

    const site = yield* Cloudflare.Website.StaticSite("Cutout", {
      ...(isProd ? { name: "cutout" } : {}),
      command: "bun run build",
      outdir: "dist",
      compatibility: {
        date: "2026-11-03",
      },
      assets: {
        notFoundHandling: "single-page-application",
      },
      dev: {
        command: "bun run dev",
      },
      memo: {
        include: [
          "index.html",
          "package.json",
          "vite.config.ts",
          "public/**",
          "scripts/**",
          "src/**",
        ],
        lockfile: true,
      },
    }).pipe(Alchemy.AdoptPolicy.adopt(isProd));

    return {
      url: site.url,
    };
  }),
);

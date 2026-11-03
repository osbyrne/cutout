import { defineConfig } from "vite";
import solid from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { VitePWA } from "vite-plugin-pwa";

const isolationHeaders = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^onnxruntime-web(?:\/webgpu)?$/,
        replacement: "onnxruntime-web/wasm",
      },
    ],
  },
  plugins: [
    solid(),
    tailwindcss(),
    VitePWA({
      registerType: "prompt",
      injectRegister: false,
      includeAssets: [
        "icon.svg",
        "icons/*.png",
        "samples/*.jpg",
        "samples/*.png",
      ],
      manifest: {
        id: "/",
        name: "Cutout — Background remover",
        short_name: "Cutout",
        description:
          "Keep the good part. Private, on-device background removal.",
        theme_color: "#f7f8f7",
        background_color: "#f7f8f7",
        display: "standalone",
        start_url: "/",
        scope: "/",
        icons: [
          {
            src: "/icons/icon-192.png",
            sizes: "192x192",
            type: "image/png",
            purpose: "any",
          },
          {
            src: "/icons/icon-512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "any",
          },
          {
            src: "/icons/maskable-512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
      workbox: {
        clientsClaim: true,
        globPatterns: ["**/*.{js,mjs,css,html,svg,png,jpg,webmanifest}"],
        globIgnores: ["models/**"],
        maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
        navigateFallbackDenylist: [/^\/models\//],
        cleanupOutdatedCaches: true,
        runtimeCaching: [
          {
            urlPattern: ({ url }) =>
              url.origin === self.location.origin &&
              url.pathname.startsWith("/models/1.7.0/"),
            handler: "CacheFirst",
            options: {
              cacheName: "cutout-model-1.7.0-fp16",
              cacheableResponse: { statuses: [200] },
            },
          },
        ],
      },
    }),
  ],
  worker: { format: "es" },
  server: { headers: isolationHeaders },
  preview: { headers: isolationHeaders, port: 4173, strictPort: true },
});

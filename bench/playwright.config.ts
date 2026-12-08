import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";

const port = 4174;

// Benchmarks run against a production build made with VITE_BENCH=1, which
// lets the page force the worker count and threads per worker.
export default defineConfig({
  testDir: ".",
  testMatch: "*.bench.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 4 * 60 * 60 * 1000,
  reporter: "list",
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    viewport: { width: 1440, height: 1080 },
  },
  webServer: {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    command: `bun run models:prepare && VITE_BENCH=1 vite build --outDir dist-bench && vite preview --outDir dist-bench --host 127.0.0.1 --port ${port} --strictPort`,
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: false,
    timeout: 300_000,
  },
});

import { readFileSync } from "node:fs";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type ProxyOptions } from "vite";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

/**
 * `npm run dev` (and `preview`) forwards `/api/*` to a deployed BlastGuard when `BLASTGUARD_API_URL` is set, for
 * example the stack's DashboardUrl output. The dashboard itself only ever calls relative `/api/*` paths.
 */
function apiProxy(): Record<string, ProxyOptions> | undefined {
  const target = process.env["BLASTGUARD_API_URL"];
  if (target === undefined || target === "") return undefined;
  const url = new URL(target);
  if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
    throw new Error(`BLASTGUARD_API_URL must be an https URL (or localhost). Got ${target}`);
  }
  return { "/api": { target: url.origin, changeOrigin: true, secure: true } };
}

const proxy = apiProxy();

export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  server: proxy === undefined ? {} : { proxy },
  preview: proxy === undefined ? {} : { proxy },
});

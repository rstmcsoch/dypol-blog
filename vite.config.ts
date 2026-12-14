import { defineConfig } from "vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { cloudflare } from "@cloudflare/vite-plugin";
// @ts-expect-error JS plugin alongside the TS vite config
import { grokPwaPlugin } from "./scripts/grok-pwa-plugin.mjs";
// @ts-expect-error JS plugin alongside the TS vite config
import { appEnvPlugin } from "./scripts/app-env-plugin.mjs";
// @ts-expect-error JS plugin alongside the TS vite config
import { adminObfuscationPlugin, OPAQUE_OUTPUT_NAMES } from "./scripts/admin-obfuscation-plugin.mjs";

// `0.0.0.0:8080` is the live-preview contract — don't change host/port.
// The dev server starts once `src/router.tsx` and `src/routes/` exist — see
// AGENTS.md § "First scaffold".
export default defineConfig(() => ({
  server: {
    host: "0.0.0.0",
    port: 8080,
    strictPort: true,
    allowedHosts: [".e2b.app"],
  },
  preview: {
    host: "127.0.0.1",
    port: 8081,
    strictPort: true,
  },
  resolve: { tsconfigPaths: true },
  build: {
    // Opaque hashed names so DevTools Network never shows ArticlePage / AdminShell.
    // Applied to the client emit; SSR server bundle keeps its own naming from the plugin.
    rollupOptions: {
      output: {
        entryFileNames: OPAQUE_OUTPUT_NAMES.entryFileNames,
        chunkFileNames: OPAQUE_OUTPUT_NAMES.chunkFileNames,
        assetFileNames: OPAQUE_OUTPUT_NAMES.assetFileNames,
      },
    },
    sourcemap: false,
  },
  plugins: [
    // Runs the app inside workerd with the D1 (DB) and R2 (MEDIA) bindings from
    // wrangler.jsonc, in dev and in the production build.
    cloudflare({ viteEnvironment: { name: "ssr" } }),
    // Dev-only /__app-env, read by scripts/check-auth-invariant.mjs.
    appEnvPlugin(),
    // PWA head + ?install=1 tutorial page; runs before Start/Nitro.
    grokPwaPlugin(),
    tailwindcss(),
    tanstackStart(),
    viteReact(),
    // Admin-panel chunks only: heavy obfuscation. Readers stay on Vite minify.
    adminObfuscationPlugin(),
  ],
}));

import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };
const stub = fileURLToPath(new URL("./src/viewer/no-tauri.ts", import.meta.url));
const TAURI = ["@tauri-apps/api/core", "@tauri-apps/api/event", "@tauri-apps/api/window", "@tauri-apps/plugin-dialog", "@tauri-apps/plugin-http", "@tauri-apps/plugin-opener", "@fabianlars/tauri-plugin-oauth"];

// The web viewer of shared boards: same source as the app, no native side, served by trama-server.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), ["TRAMA_"]);
  return {
    root: fileURLToPath(new URL("./viewer", import.meta.url)),
    envDir: process.cwd(),
    plugins: [react()],
    clearScreen: false,
    envPrefix: "TRAMA_VIEWER_PUBLIC_",
    resolve: { alias: TAURI.map((find) => ({ find, replacement: stub })) },
    define: {
      __APP_VERSION__: JSON.stringify(version),
      "import.meta.env.VITE_MAPBOX_TOKEN": JSON.stringify(""),
      "import.meta.env.TRAMA_PUBLIC_SHARING_URL": JSON.stringify(""),
      ...Object.fromEntries(["MIOT_BASE_URL", "MIOT_LOGIN_URL", "MIOT_OAUTH_TOKEN_URL", "MIOT_API_URL", "MIOT_OIDC_ISSUER", "MIOT_OIDC_CLIENT_ID", "MIOT_OIDC_CONNECTIONS", "MIOT_OIDC_PASSWORDLESS"].map((n) => [`import.meta.env.${n}`, JSON.stringify("")])),
    },
    build: { outDir: fileURLToPath(new URL("./dist-viewer", import.meta.url)), emptyOutDir: true },
    server: {
      port: 1430,
      strictPort: true,
      fs: { allow: [fileURLToPath(new URL(".", import.meta.url))] },
      proxy: {
        "/api": { target: env.TRAMA_VIEWER_DEV_SERVER || "http://127.0.0.1:8787", changeOrigin: false },
        "/dev": { target: env.TRAMA_VIEWER_DEV_SERVER || "http://127.0.0.1:8787", changeOrigin: false },
      },
    },
  };
});

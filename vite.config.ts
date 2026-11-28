import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
  version: string;
};

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "MIOT_");
  return {
    plugins: [react()],
    clearScreen: false,
    // Only these names reach the bundle; a broad MIOT_ prefix would also ship
    // unrelated MIOT_* variables (CLI tokens) from the shell.
    define: {
      ...Object.fromEntries(
        ["MIOT_BASE_URL", "MIOT_LOGIN_URL", "MIOT_OAUTH_TOKEN_URL"].map((name) => [
          `import.meta.env.${name}`,
          JSON.stringify(env[name] ?? ""),
        ]),
      ),
      __APP_VERSION__: JSON.stringify(version),
    },
    server: {
      port: 1420,
      strictPort: true,
      // The browser build cannot call the platform cross-origin, so the dev
      // server forwards the token exchange.
      proxy: env.MIOT_BASE_URL
        ? {
            "/miot-platform": {
              target: env.MIOT_BASE_URL,
              changeOrigin: true,
              rewrite: (path) => path.replace(/^\/miot-platform/, ""),
            },
          }
        : undefined,
    },
  };
});

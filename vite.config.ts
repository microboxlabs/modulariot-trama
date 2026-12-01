import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
  version: string;
};

export default defineConfig(({ mode, command }) => {
  const env = loadEnv(mode, process.cwd(), ["MIOT_", "VITE_MAPBOX_"]);
  return {
    plugins: [react()],
    clearScreen: false,
    // useAuth reads import.meta.env whole, which would carry every VITE_ variable
    // into a release build; the Mapbox dev token reaches the dev server only.
    envPrefix: "TRAMA_PUBLIC_",
    // Only these names reach the bundle; a broad MIOT_ prefix would also ship
    // unrelated MIOT_* variables (CLI tokens) from the shell.
    define: {
      ...Object.fromEntries(
        ["MIOT_BASE_URL", "MIOT_LOGIN_URL", "MIOT_OAUTH_TOKEN_URL", "MIOT_API_URL", "MIOT_OIDC_ISSUER", "MIOT_OIDC_CLIENT_ID", "MIOT_OIDC_CONNECTIONS", "MIOT_OIDC_DB_CONNECTION", "MIOT_OIDC_PASSWORDLESS"].map((name) => [
          `import.meta.env.${name}`,
          JSON.stringify(env[name] ?? ""),
        ]),
      ),
      __APP_VERSION__: JSON.stringify(version),
      "import.meta.env.VITE_MAPBOX_TOKEN": JSON.stringify(command === "serve" ? (env.VITE_MAPBOX_TOKEN ?? "") : ""),
    },
    server: {
      port: 1420,
      strictPort: true,
      // The browser build cannot call the platform cross-origin, so the dev
      // server forwards the token exchange.
      proxy: {
        ...(env.MIOT_BASE_URL && {
          "/miot-platform": {
            target: env.MIOT_BASE_URL,
            changeOrigin: true,
            rewrite: (path: string) => path.replace(/^\/miot-platform/, ""),
          },
        }),
      },
    },
  };
});

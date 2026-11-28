import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";

// The browser dev build reaches AI providers through the dev server (the
// desktop shell uses the http plugin); same hosts as the http capability scope.
const AI_HOSTS = [
  "api.openai.com",
  "auth.openai.com",
  "api.anthropic.com",
  "generativelanguage.googleapis.com",
  "api.x.ai",
  "github.com",
  "api.github.com",
];

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
  version: string;
};

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), ["MIOT_", "TRAMA_"]);
  return {
    plugins: [react()],
    clearScreen: false,
    // Only these names reach the bundle; a broad MIOT_ prefix would also ship
    // unrelated MIOT_* variables (CLI tokens) from the shell.
    define: {
      ...Object.fromEntries(
        ["MIOT_BASE_URL", "MIOT_LOGIN_URL", "MIOT_OAUTH_TOKEN_URL", "TRAMA_OPENAI_PLAN_USAGE", "TRAMA_GITHUB_CLIENT_ID"].map((name) => [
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
      proxy: {
        ...(env.MIOT_BASE_URL && {
          "/miot-platform": {
            target: env.MIOT_BASE_URL,
            changeOrigin: true,
            rewrite: (path: string) => path.replace(/^\/miot-platform/, ""),
          },
        }),
        ...Object.fromEntries(
          AI_HOSTS.map((host) => [
            `/ai-proxy/${host}`,
            {
              target: `https://${host}`,
              changeOrigin: true,
              rewrite: (path: string) => path.slice(`/ai-proxy/${host}`.length),
              configure: (proxy: { on(event: "proxyReq", fn: (req: { removeHeader(h: string): void }) => void): void }) =>
                proxy.on("proxyReq", (req) => {
                  req.removeHeader("origin");
                  req.removeHeader("referer");
                }),
            },
          ]),
        ),
      },
    },
  };
});

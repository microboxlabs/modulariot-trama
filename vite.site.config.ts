import { defineConfig, type Plugin } from "vite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { enterprisePanel, planCards, type Offer } from "./site/offers.ts";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** Fills `<!-- figure:name -->` and `<!-- part:name -->` with files of `site/figures` and `site/parts`, and the two offers markers with the plans of `site/offers.json`. */
function fill(): Plugin {
  return {
    name: "trama-site-fill",
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        const offers = JSON.parse(readFileSync(at("./site/offers.json"), "utf8")) as Offer[];
        return html
          .replaceAll(/<!-- part:([a-z-]+) -->/g, (_, name: string) => readFileSync(at(`./site/parts/${name}.html`), "utf8"))
          .replaceAll(/<!-- figure:([a-z-]+) -->/g, (_, name: string) => readFileSync(at(`./site/figures/${name}.svg`), "utf8"))
          .replace("<!-- offers:cards -->", planCards(offers))
          .replace("<!-- offers:enterprise -->", enterprisePanel(offers));
      },
    },
  };
}

// Trama's public site. Everything but index.html and robots.txt is emitted under /site/, so
// trama-server can serve it next to the web viewer bundle (TRAMA_SITE_DIR).
export default defineConfig({
  root: at("./site"),
  appType: "mpa",
  plugins: [fill()],
  clearScreen: false,
  // The platform API the payment page (pagar.html) calls.
  define: { __PLATFORM_API__: JSON.stringify(process.env.TRAMA_SITE_PLATFORM_API_URL?.trim().replace(/\/+$/, "") || "https://api.modulariot.com") },
  build: { outDir: at("./dist-site"), emptyOutDir: true, assetsDir: "site/assets", rolldownOptions: { input: [at("./site/index.html"), at("./site/descargar.html"), at("./site/pagar.html")] } },
  server: {
    port: 1440,
    strictPort: true,
    // The beta form and the downloads page talk to a local trama-server.
    proxy: { "/api": "http://127.0.0.1:8787", "/downloads": "http://127.0.0.1:8787" },
  },
});

import { defineConfig, type Plugin } from "vite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { enterprisePanel, planCards, type Offer } from "./site/offers.ts";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** Fills `<!-- figure:name -->` with `site/figures/name.svg` and the two offers markers with the plans of `site/offers.json`. */
function fill(): Plugin {
  return {
    name: "trama-site-fill",
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        const offers = JSON.parse(readFileSync(at("./site/offers.json"), "utf8")) as Offer[];
        return html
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
  build: { outDir: at("./dist-site"), emptyOutDir: true, assetsDir: "site/assets" },
  server: { port: 1440, strictPort: true },
});

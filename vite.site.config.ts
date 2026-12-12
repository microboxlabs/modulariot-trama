import { defineConfig, type Plugin } from "vite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { enterprisePanel, planCards, soldOnline } from "./site/offers.ts";
import { MAIN_ALIASES } from "./site/downloads.ts";
import { structuredData, type SiteOffer } from "./site/seo.ts";
import { trimTrailingSlashes } from "./src/sharing/api.ts";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const platformApi = new URL(process.env.TRAMA_SITE_PLATFORM_API_URL?.trim() || "https://api.modulariot.com");
if (platformApi.protocol !== "https:" || !platformApi.hostname.endsWith(".modulariot.com") || platformApi.port || platformApi.username || platformApi.password || platformApi.search || platformApi.hash) {
  throw new Error("TRAMA_SITE_PLATFORM_API_URL must use an HTTPS origin allowed by the checkout page CSP (https://*.modulariot.com).");
}

/** The account page's sign-in; without a client id the page says sign-in is not available. */
function oidc() {
  const raw = process.env.TRAMA_SITE_OIDC_DOMAIN?.trim() ?? "";
  const domain = trimTrailingSlashes(raw.startsWith("https://") ? raw.slice("https://".length) : raw);
  const clientId = process.env.TRAMA_SITE_OIDC_CLIENT_ID?.trim();
  const audience = process.env.TRAMA_SITE_OIDC_AUDIENCE?.trim() || null;
  if (!domain || !clientId) return null;
  if (!/^[a-z0-9.-]+$/i.test(domain)) throw new Error("TRAMA_SITE_OIDC_DOMAIN must be a host name, such as auth.example.com.");
  return { domain, clientId, audience };
}

function fill(): Plugin {
  return {
    name: "trama-site-fill",
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        const offers = JSON.parse(readFileSync(at("./site/offers.json"), "utf8")) as SiteOffer[];
        return html
          .replaceAll(/<!-- part:([a-z-]+) -->/g, (_, name: string) => readFileSync(at(`./site/parts/${name}.html`), "utf8"))
          .replaceAll(/<!-- figure:([a-z-]+) -->/g, (_, name: string) => readFileSync(at(`./site/figures/${name}.svg`), "utf8"))
          .replace("<!-- offers:cards -->", planCards(offers))
          .replace("<!-- offers:enterprise -->", enterprisePanel(offers))
          .replace("<!-- structured-data -->", () => structuredData(offers.filter(soldOnline), MAIN_ALIASES));
      },
    },
  };
}

// Assets use /site/ to avoid collisions with the viewer bundle.
export default defineConfig({
  root: at("./site"),
  appType: "mpa",
  plugins: [fill()],
  clearScreen: false,
  // The platform API the payment and account pages call.
  define: { __PLATFORM_API__: JSON.stringify(platformApi.origin + trimTrailingSlashes(platformApi.pathname)), __OIDC__: JSON.stringify(oidc()) },
  build: { outDir: at("./dist-site"), emptyOutDir: true, assetsDir: "site/assets", rolldownOptions: { input: [at("./site/index.html"), at("./site/download.html"), at("./site/payment.html"), at("./site/account.html"), at("./site/telemetria.html")] } },
  server: {
    port: 1440,
    strictPort: true,
    // The beta form and the downloads page talk to a local trama-server.
    proxy: { "/api": "http://127.0.0.1:8787", "/downloads": "http://127.0.0.1:8787" },
  },
});

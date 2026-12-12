import { readFileSync } from "node:fs";
import { Window } from "happy-dom";
import { build } from "vite";
import { afterAll, assert, beforeAll, expect, it } from "vitest";
import catalog from "../site/offers.json";

const origin = "https://trama.modulariot.com";
const paths = ["/", "/download.html", "/telemetria.html"];
const window = new Window();
const parser = new window.DOMParser();
const pages = new Map<string, ReturnType<typeof parser.parseFromString>>();

beforeAll(async () => {
  const result = await build({ configFile: "vite.site.config.ts", logLevel: "silent", build: { write: false } });
  assert("output" in result);
  for (const file of result.output) {
    if (file.type === "asset" && file.fileName.endsWith(".html")) {
      const path = file.fileName === "index.html" ? "/" : `/${file.fileName}`;
      pages.set(path, parser.parseFromString(String(file.source), "text/html"));
    }
  }
});

afterAll(() => window.happyDOM.close());

it("allows crawling of public pages and lists them in the sitemap", () => {
  const robots = readFileSync("site/public/robots.txt", "utf8").split("\n");
  const sitemap = parser.parseFromString(readFileSync("site/public/sitemap.xml", "utf8"), "application/xml");
  const urls = [...sitemap.querySelectorAll("url > loc")].map((loc) => loc.textContent);
  expect(urls.sort()).toEqual(paths.map((path) => origin + path));
  const allowed = [...paths, "/sitemap.xml"].map((path) => `Allow: ${path}$`);
  expect(robots).toContain("User-agent: *");
  expect(robots).toContain(`Sitemap: ${origin}/sitemap.xml`);
  expect(robots).toContain("Disallow: /");
  expect(robots.filter((line) => line.startsWith("Allow:")).sort()).toEqual([...allowed, "Allow: /site/"].sort());
});

it.each(paths)("links to %s and declares its canonical URL", (path) => {
  const page = pages.get(path)!;
  expect(page.querySelector('link[rel="canonical"]')?.getAttribute("href")).toBe(origin + path);
  expect(page.querySelector('meta[name="robots"][content*="noindex"]')).toBeNull();
  expect(pages.get("/")!.querySelector(`a[href="${path}"]`)).toBeTruthy();
});

it.each(["/account.html", "/payment.html"])("marks %s as noindex", (path) => {
  expect(pages.get(path)!.querySelector('meta[name="robots"]')?.getAttribute("content")).toBe("noindex");
});

it("publishes the installer and monthly plans in the homepage's structured data", () => {
  const home = pages.get("/")!;
  const script = home.querySelector('script[type="application/ld+json"]')!;
  const graph = JSON.parse(script.textContent)["@graph"];
  const byType = (type: string) => graph.find((item: Record<string, unknown>) => item["@type"] === type);
  expect(byType("WebSite")).toMatchObject({ name: "Trama", url: origin + "/" });
  const app = byType("SoftwareApplication");
  expect(app.publisher["@id"]).toBe(byType("Organization")["@id"]);
  expect(app.downloadUrl).toBe(`${origin}/downloads/Trama-latest.dmg`);
  const plans = [...home.querySelectorAll("article.plan [data-plan-link]")].map((link) => {
    const plan = catalog.find((offer) => offer.code === link.getAttribute("data-plan-link"));
    assert(plan);
    return plan;
  });
  expect(app.offers).toEqual(plans.map((plan) => expect.objectContaining({
    name: `${plan.name} mensual`,
    priceSpecification: {
      "@type": "UnitPriceSpecification",
      price: plan.monthlyPrice,
      priceCurrency: plan.currency,
      unitCode: "MON",
    },
  })));
});

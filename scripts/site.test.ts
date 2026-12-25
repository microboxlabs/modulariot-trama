import { readFileSync } from "node:fs";
import { Window } from "happy-dom";
import { build } from "vite";
import { afterAll, assert, beforeAll, expect, it, vi } from "vitest";
import catalog from "../site/offers.json";
import { KINDS, MAIN_ALIASES } from "../site/downloads";

const origin = "https://trama.modulariot.com";
const paths = ["/", "/download.html", "/telemetry.html"];
const window = new Window();
const parser = new window.DOMParser();
const pages = new Map<string, ReturnType<typeof parser.parseFromString>>();
const sources = new Map<string, string>();

beforeAll(async () => {
  const result = await build({ configFile: "vite.site.config.ts", logLevel: "silent", build: { write: false } });
  assert("output" in result);
  for (const file of result.output) {
    if (file.type === "asset" && file.fileName.endsWith(".html")) {
      const path = file.fileName === "index.html" ? "/" : `/${file.fileName}`;
      sources.set(path, String(file.source));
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
  const allowed = [...paths, "/telemetria.html", "/sitemap.xml"].map((path) => `Allow: ${path}$`);
  expect(robots).toContain("User-agent: *");
  expect(robots.filter((line) => line.startsWith("Sitemap:"))).toEqual([`Sitemap: ${origin}/sitemap.xml`, `Sitemap: ${origin}/blog/sitemap.xml`]);
  expect(robots).toContain("Disallow: /");
  expect(robots.filter((line) => line.startsWith("Allow:")).sort()).toEqual([...allowed, "Allow: /site/", "Allow: /blog/"].sort());
});

it.each(paths)("keeps the blog links on %s hidden until the server shows them", (path) => {
  const links = [...pages.get(path)!.querySelectorAll('a[href="/blog/"]')];
  expect(links).toHaveLength(2);
  for (const link of links) {
    expect(link.hasAttribute("data-blog")).toBe(true);
    expect(link.hasAttribute("hidden")).toBe(true);
  }
  expect(sources.get(path)!.split("data-blog hidden").length - 1).toBe(2);
});

it.each(paths)("links to %s and declares its canonical URL", (path) => {
  const page = pages.get(path)!;
  expect(page.querySelector('link[rel="canonical"]')?.getAttribute("href")).toBe(origin + path);
  expect(page.querySelector('meta[name="robots"][content*="noindex"]')).toBeNull();
  expect(pages.get("/")!.querySelector(`a[href="${path}"]`)).toBeTruthy();
});

it("builds the telemetry page only at its new address", () => {
  expect(pages.has("/telemetria.html")).toBe(false);
  expect(pages.get("/telemetry.html")!.title).toBe("Qué envía Trama");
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
  expect(app.operatingSystem).toBe("macOS, Windows, Linux");
  expect(app.downloadUrl).toEqual([`${origin}/downloads/Trama-latest.dmg`, `${origin}/downloads/Trama-latest-setup.exe`, `${origin}/downloads/Trama-latest.AppImage`]);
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

it("offers macOS, Windows and Linux on the homepage and in the download page's metadata", () => {
  expect(pages.get("/")!.querySelector("#download .lead")?.textContent).toBe("Para macOS, Windows y Linux.");
  const download = pages.get("/download.html")!;
  for (const text of [download.title, download.querySelector('meta[name="description"]')?.getAttribute("content"), download.querySelector('meta[property="og:title"]')?.getAttribute("content")]) {
    expect(text).toMatch(/macOS, Windows y Linux/);
  }
  for (const page of pages.values()) expect(page.body.textContent).not.toMatch(/en preparación/i);
});

it("links each system's current installer without JavaScript", () => {
  const download = pages.get("/download.html")!;
  expect(download.querySelector("[data-dl]")?.getAttribute("data-dl")).toBe("unknown");
  const hrefs = (selector: string) => [...download.querySelectorAll(selector)].map((a) => a.getAttribute("href"));
  expect(hrefs("[data-dl-actions] a")).toEqual(MAIN_ALIASES);
  expect(["macos", "windows", "linux"].flatMap((system) => hrefs(`[data-state-${system}] a`))).toEqual(MAIN_ALIASES);
  expect([...download.querySelectorAll("[data-install]")].filter((section) => section.hasAttribute("hidden"))).toEqual([]);
});

it.each(["{", '{"version":"invalid"}'])("keeps the download aliases when latest.json contains %s", async (body) => {
  const download = pages.get("/download.html")!.cloneNode(true);
  vi.resetModules();
  vi.stubGlobal("document", download);
  vi.stubGlobal("matchMedia", window.matchMedia.bind(window));
  vi.stubGlobal("IntersectionObserver", window.IntersectionObserver);
  const fetch = vi.fn(async () => new Response(body));
  vi.stubGlobal("fetch", fetch);
  try {
    await import("../site/main");
    expect(fetch).toHaveBeenCalledWith("/downloads/latest.json", { cache: "no-cache" });
    expect(download.querySelector("[data-dl]")?.getAttribute("data-dl")).toBe("unknown");
    expect([...download.querySelectorAll("[data-dl-actions] a")].map((a) => a.getAttribute("href"))).toEqual(MAIN_ALIASES);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("links only aliases the server redirects", () => {
  const server = readFileSync("src-tauri/crates/trama-server/src/downloads.rs", "utf8");
  const block = /const ALIASES: \[\(&str, &str\); \d+\] = \[([\s\S]*?)\];/.exec(server)?.[1] ?? "";
  const alias = /pub const ALIAS: &str = "([^"]+)";/.exec(server)?.[1];
  assert(alias);
  const served = [alias, ...[...block.matchAll(/\("([^"]+)", "[^"]+"\)/g)].map((m) => m[1])].map((name) => `/downloads/${name}`);
  expect(KINDS.map((kind) => kind.alias).sort()).toEqual([...new Set(served)].sort());
  const linked = [...pages.values()].flatMap((page) => [...page.querySelectorAll('a[href^="/downloads/"]')].map((a) => a.getAttribute("href")));
  expect(linked.length).toBeGreaterThan(0);
  for (const href of linked) expect(KINDS.map((kind) => kind.alias)).toContain(href);
});

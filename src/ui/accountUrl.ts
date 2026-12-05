import { SLUG } from "../platform/organization";
import { trimTrailingSlashes } from "../sharing/api";

/** `<site>/account.html?org=<slug>`: the site's page where the organisation's plan is chosen and paid. */
export function accountUrl(site: string, slug: string): string {
  if (!SLUG.test(slug)) throw new Error("invalid organization slug");
  const base = new URL(site);
  const local = import.meta.env.DEV && base.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
  if ((base.protocol !== "https:" && !local) || base.username || base.password || base.search || base.hash) {
    throw new Error("La página de tu cuenta requiere una dirección HTTPS.");
  }
  return `${base.origin}${trimTrailingSlashes(base.pathname)}/account.html?org=${slug}`;
}

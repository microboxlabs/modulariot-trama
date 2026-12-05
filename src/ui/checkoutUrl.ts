import { SESSION_ID } from "../platform/plan";
import { trimTrailingSlashes } from "../sharing/api";

/** `<site>/payment.html#s=<id>`: the id travels in the fragment, which is never sent to a server. */
export function checkoutUrl(site: string, id: string): string {
  if (!SESSION_ID.test(id)) throw new Error("invalid checkout session id");
  const base = new URL(site);
  const local = import.meta.env.DEV && base.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
  if ((base.protocol !== "https:" && !local) || base.username || base.password || base.search || base.hash) {
    throw new Error("La página de pago requiere una dirección HTTPS.");
  }
  return `${base.origin}${trimTrailingSlashes(base.pathname)}/payment.html#s=${id}`;
}

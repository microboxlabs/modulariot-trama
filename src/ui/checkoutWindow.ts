// The card payment page of the product site in its own window. The label `checkout` is in no
// capability file, so the page has no IPC; it is a separate webview with no opener.
import { SESSION_ID } from "../platform/plan";
import { trimTrailingSlashes } from "../sharing/api";

export const CHECKOUT_LABEL = "checkout";

/** `<site>/pagar.html#s=<id>`: the id travels in the fragment, which is never sent to a server. */
export function checkoutUrl(site: string, id: string): string {
  if (!SESSION_ID.test(id)) throw new Error("invalid checkout session id");
  const base = new URL(site);
  const local = import.meta.env.DEV && base.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
  if ((base.protocol !== "https:" && !local) || base.username || base.password || base.search || base.hash) {
    throw new Error("La página de pago requiere una dirección HTTPS.");
  }
  return `${base.origin}${trimTrailingSlashes(base.pathname)}/pagar.html#s=${id}`;
}

export interface CheckoutWindow {
  /** Closes the window without calling `onClosed`. */
  close(): void;
}

/** Opens the payment page; `onClosed` runs when the person closes the window. */
export type OpenCheckout = (url: string, title: string, onClosed: () => void) => Promise<CheckoutWindow>;

export const openCheckoutWindow: OpenCheckout = async (url, title, onClosed) => {
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  await (await WebviewWindow.getByLabel(CHECKOUT_LABEL))?.close();
  const win = new WebviewWindow(CHECKOUT_LABEL, { url, title, width: 980, height: 760, minWidth: 420, minHeight: 560, center: true, focus: true });
  await new Promise<void>((resolve, reject) => {
    void win.once("tauri://created", () => resolve());
    void win.once<unknown>("tauri://error", (e) => reject(new Error(String(e.payload))));
  });
  let closing = false;
  void win.once("tauri://destroyed", () => {
    if (!closing) onClosed();
  });
  return {
    close() {
      closing = true;
      void win.close();
    },
  };
};

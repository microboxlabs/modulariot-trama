import { isDesktop } from "../storage/storage";

export const PROXY_PREFIX = "/ai-proxy/";

/**
 * The desktop shell fetches outside the webview (no CORS, scoped in
 * capabilities). The browser dev build goes through the Vite proxy.
 */
export async function aiFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const req = new Request(input, init);
  if (isDesktop()) {
    const { fetch } = await import("@tauri-apps/plugin-http");
    return fetch(req);
  }
  const url = new URL(req.url);
  const proxied = `${PROXY_PREFIX}${url.host}${url.pathname}${url.search}`;
  return fetch(new Request(proxied, req));
}

export async function readError(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as
    | { error?: { message?: string } | string; error_description?: string; message?: string }
    | null;
  const msg =
    (typeof body?.error === "object" ? body.error.message : undefined) ??
    body?.error_description ??
    body?.message ??
    (typeof body?.error === "string" ? body.error : undefined);
  return msg ? `${res.status}: ${msg}` : `El servidor respondió ${res.status}.`;
}

import { BRAND } from "../brand";
import { isDesktop } from "../storage/storage";
import {
  buildLoginUrl,
  parseSession,
  randomState,
  readCallback,
  readTokenResponse,
  tokenRequest,
  type AuthConfig,
  type Session,
} from "./handoff";
import type { AuthorizationServer } from "oauth4webapi";
import { configuredServer } from "../sharing/api";
import { callbackChannel, type OnUrl } from "./appLink";
import { authorizationUrl, discover, newPending, openLoopback, redeemCallback, refreshTokens, type Fetcher, type OidcConfig, type Tokens } from "./oidc";

const TIMEOUT_MS = 180_000;
const BROWSER_SESSION = "miot-auth:session";
const BROWSER_PENDING = "miot-auth:pending";
export const BROWSER_CALLBACK_PATH = "/auth/callback";
const DEV_PROXY = "/miot-platform";

export interface SessionStore {
  read(): Promise<Session | null>;
  write(session: Session): Promise<void>;
  clear(): Promise<void>;
}

class KeychainStore implements SessionStore {
  private invoke = () => import("@tauri-apps/api/core").then((m) => m.invoke);
  async read() {
    return parseSession(await (await this.invoke())<string | null>("session_read"));
  }
  async write(session: Session) {
    await (await this.invoke())("session_write", { value: JSON.stringify(session) });
  }
  async clear() {
    await (await this.invoke())("session_delete");
  }
}

/** Browser dev build only: the session lasts as long as the tab. */
class TabStore implements SessionStore {
  async read() {
    return parseSession(sessionStorage.getItem(BROWSER_SESSION));
  }
  async write(session: Session) {
    sessionStorage.setItem(BROWSER_SESSION, JSON.stringify(session));
  }
  async clear() {
    sessionStorage.removeItem(BROWSER_SESSION);
  }
}

export const createSessionStore = (): SessionStore => (isDesktop() ? new KeychainStore() : new TabStore());

const CALLBACK_PAGE = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>${BRAND.product}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.5 system-ui,-apple-system,sans-serif;background:#fcfcfb;color:#141414}
main{text-align:center;padding:32px 36px;background:#fff;border-radius:16px;box-shadow:0 0 0 1px rgba(0,0,0,.05),0 8px 30px rgba(0,0,0,.06)}
h1{font-size:18px;margin:0 0 6px}p{margin:0;color:#6b6b70}
@media (prefers-color-scheme:dark){body{background:#111827;color:#f3f4f6}main{background:#1f2937;box-shadow:0 0 0 1px rgba(243,244,246,.08)}p{color:#9ca3af}}</style></head>
<body><main><h1>Vuelve a ${BRAND.product}</h1><p>Ya puedes cerrar esta pestaña.</p></main></body></html>`;

/** Waits for the browser to reach the loopback server after `open` sends it to the login page. */
export async function awaitCallback(onUrl: OnUrl, open: () => Promise<void>, signal: AbortSignal): Promise<string> {
  let unlisten = () => {};
  let timer = 0;
  try {
    return await new Promise<string>((resolve, reject) => {
      timer = window.setTimeout(
        () => reject(new Error("Se agotó el tiempo de espera del navegador.")),
        TIMEOUT_MS,
      );
      signal.addEventListener("abort", () => reject(new DOMException("Cancelado", "AbortError")));
      onUrl(resolve)
        .then((off) => {
          unlisten = off;
          return open();
        })
        .catch(reject);
    });
  } finally {
    clearTimeout(timer);
    unlisten();
  }
}

/** Desktop: loopback server from tauri-plugin-oauth, system browser, token exchange outside the WebView's CORS. */
export async function desktopLogin(config: AuthConfig, signal: AbortSignal): Promise<Session> {
  const [{ start, cancel, onUrl }, { openUrl }, { fetch }] = await Promise.all([
    import("@fabianlars/tauri-plugin-oauth"),
    import("@tauri-apps/plugin-opener"),
    import("@tauri-apps/plugin-http"),
  ]);
  const state = randomState();
  const port = await start({ response: CALLBACK_PAGE });
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  try {
    const callbackUrl = await awaitCallback(onUrl, () => openUrl(buildLoginUrl(config.loginUrl, redirectUri, state)), signal);
    const code = readCallback(callbackUrl, state);
    const res = await fetch(config.tokenUrl, tokenRequest(code, redirectUri, state));
    return await readTokenResponse(res, config.baseUrl);
  } finally {
    cancel(port).catch(() => {});
  }
}

export const httpFetch = async (): Promise<Fetcher> => (await import("@tauri-apps/plugin-http")).fetch;

/** Desktop OIDC: discovery, the provider's login page in the system browser, the code redeemed natively. */
export async function desktopOidcLogin(config: OidcConfig, signal: AbortSignal, connection?: string): Promise<Tokens> {
  const [{ invoke }, { openUrl }, fetcher] = await Promise.all([import("@tauri-apps/api/core"), import("@tauri-apps/plugin-opener"), httpFetch()]);
  const as = await discover(config, fetcher);
  const channel = await callbackChannel(
    await invoke<string | null>("oidc_app_link"),
    configuredServer(),
    async () => {
      const { start, cancel, onUrl } = await import("@fabianlars/tauri-plugin-oauth");
      return { open: () => openLoopback(start, CALLBACK_PAGE), onUrl, cancel };
    },
    async () => (await import("@tauri-apps/plugin-deep-link")).onOpenUrl,
  );
  try {
    const pending = await newPending(channel.redirectUri);
    const callbackUrl = await awaitCallback(channel.onUrl(pending.state), () => openUrl(authorizationUrl(as, config, { ...pending, ...(connection && { connection }) }).toString()), signal);
    const tokens = await redeemCallback(as, config, callbackUrl, pending, fetcher);
    import("@tauri-apps/api/window").then(({ getCurrentWindow }) => getCurrentWindow().setFocus()).catch(() => {});
    return tokens;
  } finally {
    channel.close();
  }
}

let discovered: { issuer: string; server: Promise<AuthorizationServer> } | null = null;

/** The provider's metadata, read once per run. */
export async function providerOf(config: OidcConfig): Promise<{ as: AuthorizationServer; fetcher: Fetcher }> {
  const fetcher = await httpFetch();
  if (discovered?.issuer !== config.issuer) {
    const server = discover(config, fetcher);
    discovered = { issuer: config.issuer, server };
    server.catch(() => {
      discovered = null;
    });
  }
  return { as: await discovered.server, fetcher };
}

export async function desktopRefresh(config: OidcConfig, refreshToken: string): Promise<Tokens> {
  const { as, fetcher } = await providerOf(config);
  return refreshTokens(as, config, refreshToken, fetcher);
}

export interface RefreshStore {
  read(): Promise<string | null>;
  write(token: string): Promise<void>;
  clear(): Promise<void>;
}

/** The refresh token stays in the OS secret store; the browser build has none. */
export function createRefreshStore(): RefreshStore {
  const invoke = () => import("@tauri-apps/api/core").then((m) => m.invoke);
  if (!isDesktop()) return { read: async () => null, write: async () => {}, clear: async () => {} };
  return {
    read: async () => (await (await invoke())<string | null>("refresh_token_read")) || null,
    write: async (token) => {
      await (await invoke())("refresh_token_write", { value: token });
    },
    clear: async () => {
      await (await invoke())("refresh_token_delete");
    },
  };
}

/** Browser dev build: the platform redirects this tab back to the Vite server. */
export function browserBeginLogin(config: AuthConfig) {
  const state = randomState();
  const redirectUri = location.origin + BROWSER_CALLBACK_PATH;
  sessionStorage.setItem(BROWSER_PENDING, JSON.stringify({ state, redirectUri }));
  location.assign(buildLoginUrl(config.loginUrl, redirectUri, state));
}

export async function browserCompleteLogin(config: AuthConfig): Promise<Session> {
  const pending = JSON.parse(sessionStorage.getItem(BROWSER_PENDING) ?? "null") as {
    state: string;
    redirectUri: string;
  } | null;
  sessionStorage.removeItem(BROWSER_PENDING);
  const here = location.href;
  history.replaceState(null, "", "/");
  if (!pending) throw new Error("No hay un inicio de sesión en curso.");
  const code = readCallback(here, pending.state);
  const tokenUrl = config.tokenUrl.startsWith(config.baseUrl)
    ? DEV_PROXY + new URL(config.tokenUrl).pathname
    : config.tokenUrl;
  const res = await fetch(tokenUrl, tokenRequest(code, pending.redirectUri, pending.state));
  return readTokenResponse(res, config.baseUrl);
}

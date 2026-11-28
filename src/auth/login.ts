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

const CALLBACK_PAGE = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>${BRAND.full}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.5 system-ui,-apple-system,sans-serif;background:#fcfcfb;color:#141414}
main{text-align:center;padding:32px 36px;background:#fff;border-radius:16px;box-shadow:0 0 0 1px rgba(0,0,0,.05),0 8px 30px rgba(0,0,0,.06)}
h1{font-size:18px;margin:0 0 6px}p{margin:0;color:#6b6b70}
@media (prefers-color-scheme:dark){body{background:#0a1524;color:#e8eff7}main{background:#13233a;box-shadow:0 0 0 1px rgba(232,239,247,.08)}p{color:#9fb0c3}}</style></head>
<body><main><h1>Vuelve a ${BRAND.full}</h1><p>Ya puedes cerrar esta pestaña.</p></main></body></html>`;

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
  let unlisten = () => {};
  let timer = 0;
  try {
    const callbackUrl = await new Promise<string>((resolve, reject) => {
      timer = window.setTimeout(
        () => reject(new Error("Se agotó el tiempo de espera del navegador.")),
        TIMEOUT_MS,
      );
      signal.addEventListener("abort", () => reject(new DOMException("Cancelado", "AbortError")));
      onUrl(resolve)
        .then((off) => {
          unlisten = off;
          return openUrl(buildLoginUrl(config.loginUrl, redirectUri, state));
        })
        .catch(reject);
    });
    const code = readCallback(callbackUrl, state);
    const res = await fetch(config.tokenUrl, tokenRequest(code, redirectUri, state));
    return await readTokenResponse(res, config.baseUrl);
  } finally {
    clearTimeout(timer);
    unlisten();
    cancel(port).catch(() => {});
  }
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

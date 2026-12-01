// Where the browser returns after sign-in: the app's own URL scheme in release builds (RFC 8252 §7.1),
// the loopback server in debug builds. The Rust command `oidc_app_link` decides which.

export type OnUrl = (handler: (url: string) => void) => Promise<() => void>;
export type ListenLinks = (handler: (urls: string[]) => void) => Promise<() => void>;

export interface Loopback {
  open(): Promise<{ port: number; redirectUri: string }>;
  onUrl: OnUrl;
  cancel(port: number): Promise<void>;
}

export interface Channel {
  redirectUri: string;
  /** Delivers the return of the flow whose `state` is given. */
  onUrl(state: string): OnUrl;
  close(): void;
}

const isReturn = (url: string, redirectUri: string, state: string) => {
  if (url.split(/[?#]/)[0] !== redirectUri) return false;
  try {
    return new URL(url).searchParams.get("state") === state;
  } catch {
    return false;
  }
};

/** Only a link to `redirectUri` with this flow's `state`, and only the first one, reaches `handler`. */
export const linkCallback = (listen: ListenLinks, redirectUri: string, state: string): OnUrl => async (handler) => {
  let done = false;
  return listen((urls) => {
    for (const url of urls) {
      if (done || !isReturn(url, redirectUri, state)) continue;
      done = true;
      handler(url);
    }
  });
};

export async function callbackChannel(appLink: string | null, loopback: () => Promise<Loopback>, listen: () => Promise<ListenLinks>): Promise<Channel> {
  if (appLink) {
    const links = await listen();
    return { redirectUri: appLink, onUrl: (state) => linkCallback(links, appLink, state), close: () => {} };
  }
  const server = await loopback();
  const { port, redirectUri } = await server.open();
  return { redirectUri, onUrl: () => server.onUrl, close: () => void server.cancel(port).catch(() => {}) };
}

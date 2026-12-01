// Where the browser returns after sign-in. Release builds (the Rust command `oidc_app_link` gives the app's scheme)
// return to the sharing server's page, which hands the result to the scheme; without a sharing server, to the
// scheme itself (RFC 8252 §7.1). Debug builds use the loopback server.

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

export const DESKTOP_CALLBACK_PATH = "/desktop/callback";

const isReturn = (url: string, link: string, state: string) => {
  if (url.split(/[?#]/)[0] !== link) return false;
  try {
    return new URL(url).searchParams.get("state") === state;
  } catch {
    return false;
  }
};

/** Only a link to `link` with this flow's `state`, and only the first one, reaches `handler`. */
export const linkCallback = (listen: ListenLinks, link: string, state: string): OnUrl => async (handler) => {
  let done = false;
  return listen((urls) => {
    for (const url of urls) {
      if (done || !isReturn(url, link, state)) continue;
      done = true;
      handler(url);
    }
  });
};

/** `sharingServer` is the build's sharing server without a trailing slash, or null. */
export async function callbackChannel(appLink: string | null, sharingServer: string | null, loopback: () => Promise<Loopback>, listen: () => Promise<ListenLinks>): Promise<Channel> {
  if (appLink) {
    const links = await listen();
    const redirectUri = sharingServer ? sharingServer + DESKTOP_CALLBACK_PATH : appLink;
    return { redirectUri, onUrl: (state) => linkCallback(links, appLink, state), close: () => {} };
  }
  const server = await loopback();
  const { port, redirectUri } = await server.open();
  return { redirectUri, onUrl: () => server.onUrl, close: () => void server.cancel(port).catch(() => {}) };
}

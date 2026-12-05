// Sign-in of the account page with Auth0's SPA library: authorization code with PKCE, tokens in memory.
import { Auth0Client } from "@auth0/auth0-spa-js";
import type { Period } from "../src/platform/plan";

export interface OidcSettings {
  domain: string;
  clientId: string;
  audience: string | null;
}

/** What the page shows again after the sign-in round trip. */
export interface Return {
  org?: string;
  offer?: string;
  period?: Period;
}

export interface SiteAuth {
  /** Finishes the sign-in when `url` is the provider's answer; null when it is not one. Throws when the provider refused. */
  callback(url: string): Promise<Return | null>;
  signedIn(): Promise<boolean>;
  /** The bearer for the platform; `fresh` skips the library's cache. */
  token(fresh: boolean): Promise<string>;
  email(): Promise<string | null>;
  signIn(back: Return): Promise<void>;
  signOut(): Promise<void>;
}

export const SCOPE = "openid profile email";

export function auth0(settings: OidcSettings, origin: string): SiteAuth {
  const client = new Auth0Client({
    domain: settings.domain,
    clientId: settings.clientId,
    cacheLocation: "memory",
    authorizationParams: { redirect_uri: `${origin}/account.html`, scope: SCOPE, ...(settings.audience ? { audience: settings.audience } : {}) },
  });
  let checked: Promise<void> | null = null;
  const ready = () => (checked ??= client.checkSession().catch(() => {}));
  return {
    async callback(url) {
      const params = new URL(url).searchParams;
      if (!params.has("state") || !(params.has("code") || params.has("error"))) return null;
      checked = Promise.resolve();
      const result = await client.handleRedirectCallback<Return>(url);
      return ("appState" in result && result.appState) || {};
    },
    async signedIn() {
      await ready();
      return client.isAuthenticated();
    },
    async token(fresh) {
      const answer = await client.getTokenSilently({ detailedResponse: true, cacheMode: fresh ? "off" : "on" });
      // Like the desktop app, the ID token is the bearer unless an API audience is configured.
      const token = settings.audience ? answer?.access_token : answer?.id_token;
      if (!token) throw new Error("no_token");
      return token;
    },
    async email() {
      return (await client.getUser())?.email ?? null;
    },
    signIn: (back) => client.loginWithRedirect({ appState: back }),
    signOut: () => client.logout({ logoutParams: { returnTo: `${origin}/account.html` } }),
  };
}

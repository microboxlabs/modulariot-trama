// Web viewer sign-in: Authorization Code with PKCE at the issuer the server names (oauth4webapi). The token lasts as long as the tab.
import type * as oauth from "oauth4webapi";
import type { LoginConfig } from "../sharing/contract";

const lib = () => import("oauth4webapi");

export const CALLBACK_PATH = "/auth/callback";
const SESSION = "trama-viewer:session";
const PENDING = "trama-viewer:pending";

interface Stored {
  accessToken: string;
  expiresAt: number;
}

export function viewerToken(now = Date.now()): string | null {
  try {
    const s = JSON.parse(sessionStorage.getItem(SESSION) ?? "null") as Stored | null;
    return s && typeof s.accessToken === "string" && s.expiresAt > now + 5000 ? s.accessToken : null;
  } catch {
    return null;
  }
}

export function keepToken(accessToken: string, expiresInSeconds: number) {
  try {
    sessionStorage.setItem(SESSION, JSON.stringify({ accessToken, expiresAt: Date.now() + expiresInSeconds * 1000 } satisfies Stored));
  } catch {
    // the page works without remembering the session
  }
}

export function forgetToken() {
  try {
    sessionStorage.removeItem(SESSION);
  } catch {
    // nothing kept
  }
}

async function server(login: LoginConfig): Promise<oauth.AuthorizationServer> {
  const oauth = await lib();
  const issuer = new URL(login.issuer);
  return oauth.processDiscoveryResponse(issuer, await oauth.discoveryRequest(issuer, { algorithm: "oidc" }));
}

/** The authorization request URL: code flow, S256 challenge, state, and the API audience when the server names one. */
export function authorizationUrl(as: Pick<oauth.AuthorizationServer, "authorization_endpoint">, login: LoginConfig, redirectUri: string, challenge: string, state: string): URL {
  if (!as.authorization_endpoint) throw new Error("El proveedor de identidad no publica su dirección de inicio de sesión.");
  const url = new URL(as.authorization_endpoint);
  url.searchParams.set("client_id", login.clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", login.scope);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  if (login.audience) url.searchParams.set("audience", login.audience);
  return url;
}

export async function beginLogin(login: LoginConfig, returnTo: string) {
  const oauth = await lib();
  const as = await server(login);
  const verifier = oauth.generateRandomCodeVerifier();
  const state = oauth.generateRandomState();
  const url = authorizationUrl(as, login, location.origin + CALLBACK_PATH, await oauth.calculatePKCECodeChallenge(verifier), state);
  sessionStorage.setItem(PENDING, JSON.stringify({ verifier, state, returnTo }));
  location.assign(url);
}

/** Finishes the redirect back from the issuer and returns the path to go back to. */
export async function completeLogin(login: LoginConfig): Promise<string> {
  const pending = JSON.parse(sessionStorage.getItem(PENDING) ?? "null") as { verifier: string; state: string; returnTo: string } | null;
  sessionStorage.removeItem(PENDING);
  if (!pending) throw new Error("No hay un inicio de sesión en curso.");
  const oauth = await lib();
  const as = await server(login);
  const client: oauth.Client = { client_id: login.clientId };
  const params = oauth.validateAuthResponse(as, client, new URL(location.href), pending.state);
  const response = await oauth.authorizationCodeGrantRequest(as, client, oauth.None(), params, location.origin + CALLBACK_PATH, pending.verifier);
  const result = await oauth.processAuthorizationCodeResponse(as, client, response);
  keepToken(result.access_token, result.expires_in ?? 3600);
  return /^\/[0-9A-Za-z]{22}$/.test(pending.returnTo) ? pending.returnTo : "/";
}

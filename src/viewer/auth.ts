// Web viewer sign-in: Authorization Code with PKCE and a nonce at the issuer the server names (oauth4webapi).
// The ID token is the session and stays in memory; only the pending request survives the redirect.
import * as oauth from "oauth4webapi";
import { codeSignIn, startEmailCode } from "../auth/auth0";
import type { LoginConfig } from "../sharing/contract";

export const CALLBACK_PATH = "/auth/callback";
export const SIGNED_OUT_PATH = "/auth/signed-out";
const PENDING = "trama-viewer:pending";
const SIGNED_OUT = "trama-viewer:signed-out";
const SILENT_AT = "trama-viewer:silent-at";
const NOTICE = "trama-viewer:notice";
export const SIGN_IN_NOT_DONE = "No se completó el inicio de sesión. Intenta de nuevo o elige otra opción.";
const MARGIN_MS = 5000;
/** Answers of a `prompt=none` request that mean the person has to sign in themselves. */
const NEEDS_INTERACTION = new Set(["login_required", "interaction_required", "consent_required", "account_selection_required"]);

interface Session {
  idToken: string;
  expiresAt: number;
}

interface Pending {
  verifier: string;
  state: string;
  nonce: string;
  returnTo: string;
  silent: boolean;
}

let session: Session | null = null;

export function viewerToken(now = Date.now()): string | null {
  return session && session.expiresAt > now + MARGIN_MS ? session.idToken : null;
}

export const hasSession = () => session !== null;

export function keepToken(idToken: string, expiresAt: number) {
  session = { idToken, expiresAt };
}

export function forgetToken() {
  session = null;
}

function read(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null) {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch {
    // without storage the sign-in still works within the page
  }
}

/** A board (`/<shareId>`) or the islands console; anything else goes home. */
const safePath = (p: unknown) => (typeof p === "string" && /^\/(?:[0-9A-Za-z]{22}|islands)$/.test(p) ? p : "/");

/** Whether a sign-in may run without the person: not after signing out, nor within a minute of the last try. */
export function silentAllowed(now = Date.now()): boolean {
  if (read(SIGNED_OUT) !== null) return false;
  const last = Number(read(SILENT_AT) ?? 0);
  const elapsed = now - last;
  return Number.isNaN(elapsed) || elapsed >= 60_000;
}

/** The notice of a sign-in that came back without a session, once. */
export function takeNotice(): string | null {
  const notice = read(NOTICE);
  write(NOTICE, null);
  return notice;
}

const signedOutReturn = (): string | null => {
  const back = read(SIGNED_OUT);
  return back && safePath(back) !== "/" ? back : null;
};

/** The path to show. After signing out it is the board, which offers the sign-in buttons again. */
export function landingPath(pathname: string): string {
  const back = pathname === SIGNED_OUT_PATH ? signedOutReturn() : null;
  if (!back) return pathname;
  history.replaceState(null, "", back);
  return back;
}

async function server(login: LoginConfig): Promise<oauth.AuthorizationServer> {
  const issuer = new URL(login.issuer);
  return oauth.processDiscoveryResponse(issuer, await oauth.discoveryRequest(issuer, { algorithm: "oidc" }));
}

/** The authorization request URL: code flow, S256 challenge, state, nonce; `prompt=none` when silent. */
export function authorizationUrl(as: Pick<oauth.AuthorizationServer, "authorization_endpoint">, login: LoginConfig, redirectUri: string, p: { challenge: string; state: string; nonce: string; silent: boolean; connection?: string }): URL {
  if (!as.authorization_endpoint) throw new Error("El proveedor de identidad no publica su dirección de inicio de sesión.");
  const url = new URL(as.authorization_endpoint);
  url.searchParams.set("client_id", login.clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", login.scope);
  url.searchParams.set("code_challenge", p.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", p.state);
  url.searchParams.set("nonce", p.nonce);
  url.searchParams.set("ui_locales", "es");
  if (p.connection) url.searchParams.set("connection", p.connection);
  if (p.silent) url.searchParams.set("prompt", "none");
  return url;
}

export async function beginLogin(login: LoginConfig, returnTo: string, { silent = false, connection }: { silent?: boolean; connection?: string } = {}) {
  const as = await server(login);
  const verifier = oauth.generateRandomCodeVerifier();
  const state = oauth.generateRandomState();
  const nonce = oauth.generateRandomNonce();
  const url = authorizationUrl(as, login, location.origin + CALLBACK_PATH, { challenge: await oauth.calculatePKCECodeChallenge(verifier), state, nonce, silent, connection });
  write(PENDING, JSON.stringify({ verifier, state, nonce, returnTo, silent } satisfies Pending));
  if (silent) write(SILENT_AT, String(Date.now()));
  else write(SIGNED_OUT, null);
  location.assign(url);
}

const oidc = (login: LoginConfig) => ({ issuer: login.issuer, clientId: login.clientId });

/** E-mails a sign-in code through the issuer's Authentication API, as the desktop app does. */
export const sendEmailCode = (login: LoginConfig, email: string) => startEmailCode(oidc(login), email, fetch, login.scope);

/** Signs in with the e-mailed code; its ID token becomes the session. */
export async function signInWithCode(login: LoginConfig, email: string, code: string) {
  const tokens = await codeSignIn(await server(login), oidc(login), email, code, fetch, { scope: login.scope, redirectUri: location.origin + CALLBACK_PATH });
  write(SIGNED_OUT, null);
  keepToken(tokens.idToken, tokens.expiresAt);
}

/** The ID token of a token endpoint answer, checked for issuer, audience, expiry and `nonce`. */
export async function idTokenSession(as: oauth.AuthorizationServer, client: oauth.Client, response: Response, nonce: string): Promise<Session> {
  const result = await oauth.processAuthorizationCodeResponse(as, client, response, { expectedNonce: nonce, requireIdToken: true });
  const claims = oauth.getValidatedIdTokenClaims(result);
  if (!result.id_token || !claims) throw new Error("El proveedor de identidad no entregó la sesión.");
  return { idToken: result.id_token, expiresAt: claims.exp * 1000 };
}

/** Finishes the redirect back from the issuer and returns the path to go back to. A silent try the
 * person must answer themselves ends without a session; so does an interactive try the person cancels
 * or the provider refuses, which leaves a notice for the sign-in buttons. */
export async function completeLogin(login: LoginConfig): Promise<string> {
  const raw = read(PENDING);
  write(PENDING, null);
  const pending = JSON.parse(raw ?? "null") as Pending | null;
  if (!pending) throw new Error("No hay un inicio de sesión en curso.");
  const returnTo = safePath(pending.returnTo);
  const as = await server(login);
  const client: oauth.Client = { client_id: login.clientId };
  let params: URLSearchParams;
  try {
    params = oauth.validateAuthResponse(as, client, new URL(location.href), pending.state);
  } catch (e) {
    if (!(e instanceof oauth.AuthorizationResponseError)) throw e;
    if (pending.silent && NEEDS_INTERACTION.has(e.error)) return returnTo;
    if (pending.silent) throw e;
    write(SILENT_AT, String(Date.now()));
    write(NOTICE, SIGN_IN_NOT_DONE);
    return returnTo;
  }
  const response = await oauth.authorizationCodeGrantRequest(as, client, oauth.None(), params, location.origin + CALLBACK_PATH, pending.verifier);
  const s = await idTokenSession(as, client, response, pending.nonce);
  keepToken(s.idToken, s.expiresAt);
  return returnTo;
}

/** The issuer's end-session request, or `null` when it publishes none. */
export function logoutUrl(as: Pick<oauth.AuthorizationServer, "end_session_endpoint">, login: LoginConfig, idToken: string | null, postLogout: string): URL | null {
  if (!as.end_session_endpoint) return null;
  const url = new URL(as.end_session_endpoint);
  url.searchParams.set("client_id", login.clientId);
  url.searchParams.set("post_logout_redirect_uri", postLogout);
  if (idToken) url.searchParams.set("id_token_hint", idToken);
  return url;
}

/** Forgets the session and ends the issuer's session too when it can. */
export async function signOut(login: LoginConfig | null, returnTo: string) {
  const idToken = session?.idToken ?? null;
  forgetToken();
  write(SIGNED_OUT, returnTo);
  const back = location.origin + SIGNED_OUT_PATH;
  const url = login ? logoutUrl(await server(login), login, idToken, back) : null;
  location.assign(url ?? back);
}

// Desktop sign-in straight at the identity provider: Authorization Code with PKCE and a nonce (oauth4webapi),
// a loopback callback on one of the registered ports, the ID token as the bearer, a refresh token for renewals.
import * as oauth from "oauth4webapi";

export interface OidcConfig {
  issuer: string;
  clientId: string;
}

export interface Tokens {
  idToken: string;
  expiresAt: number;
  refreshToken?: string;
}

export interface Pending {
  verifier: string;
  state: string;
  nonce: string;
  redirectUri: string;
}

export type Fetcher = typeof fetch;

export const OIDC_SCOPE = "openid profile email offline_access";
/** The provider accepts `http://127.0.0.1:<port>/callback` for these ports only. */
export const LOOPBACK_PORTS = [47631, 47632, 47633];
export const PORTS_BUSY = "No se pudo preparar el inicio de sesión porque otra aplicación de este equipo está usando la conexión que necesita. Cierra otros inicios de sesión abiertos e intenta de nuevo.";

export function oidcConfig(env: { MIOT_OIDC_ISSUER?: string; MIOT_OIDC_CLIENT_ID?: string }): OidcConfig | null {
  const issuer = env.MIOT_OIDC_ISSUER?.trim();
  const clientId = env.MIOT_OIDC_CLIENT_ID?.trim();
  return issuer && clientId ? { issuer, clientId } : null;
}

const client = (config: OidcConfig): oauth.Client => ({ client_id: config.clientId });

export async function discover(config: OidcConfig, fetcher: Fetcher): Promise<oauth.AuthorizationServer> {
  const issuer = new URL(config.issuer);
  const response = await oauth.discoveryRequest(issuer, { algorithm: "oidc", [oauth.customFetch]: fetcher });
  return oauth.processDiscoveryResponse(issuer, response);
}

/** Starts the loopback server on the first free registered port. */
export async function openLoopback(start: (config: { ports: number[]; response: string }) => Promise<number>, response: string): Promise<{ port: number; redirectUri: string }> {
  let port: number;
  try {
    port = await start({ ports: LOOPBACK_PORTS, response });
  } catch {
    throw new Error(PORTS_BUSY);
  }
  if (!LOOPBACK_PORTS.includes(port)) throw new Error(PORTS_BUSY);
  return { port, redirectUri: `http://127.0.0.1:${port}/callback` };
}

export async function newPending(redirectUri: string): Promise<Pending & { challenge: string }> {
  const verifier = oauth.generateRandomCodeVerifier();
  return {
    verifier,
    challenge: await oauth.calculatePKCECodeChallenge(verifier),
    state: oauth.generateRandomState(),
    nonce: oauth.generateRandomNonce(),
    redirectUri,
  };
}

/** `signup` opens the provider on its sign-up screen; `connection` goes straight to that federated provider. `prompt=login` lets the person choose the account
 * even when the browser still has a provider session, since signing out here is local. */
export function authorizationUrl(as: Pick<oauth.AuthorizationServer, "authorization_endpoint">, config: OidcConfig, p: { redirectUri: string; challenge: string; state: string; nonce: string; signup: boolean; connection?: string }): URL {
  if (!as.authorization_endpoint) throw new Error("El proveedor de identidad no publica su dirección de inicio de sesión.");
  const url = new URL(as.authorization_endpoint);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", p.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", OIDC_SCOPE);
  url.searchParams.set("code_challenge", p.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", p.state);
  url.searchParams.set("nonce", p.nonce);
  url.searchParams.set("prompt", "login");
  if (p.signup) url.searchParams.set("screen_hint", "signup");
  if (p.connection) url.searchParams.set("connection", p.connection);
  return url;
}

function tokensOf(result: oauth.TokenEndpointResponse): Tokens {
  const claims = oauth.getValidatedIdTokenClaims(result);
  if (!result.id_token || !claims) throw new Error("El proveedor de identidad no entregó la sesión.");
  return { idToken: result.id_token, expiresAt: claims.exp * 1000, ...(result.refresh_token && { refreshToken: result.refresh_token }) };
}

/** Checks the callback's state, redeems the code and checks the ID token (issuer, audience, expiry, nonce). */
export async function redeemCallback(as: oauth.AuthorizationServer, config: OidcConfig, callbackUrl: string, pending: Pending, fetcher: Fetcher): Promise<Tokens> {
  let params: URLSearchParams;
  try {
    params = oauth.validateAuthResponse(as, client(config), new URL(callbackUrl), pending.state);
  } catch (e) {
    if (e instanceof oauth.AuthorizationResponseError) throw new Error(e.error_description ?? "El proveedor de identidad rechazó el inicio de sesión.");
    throw new Error("La respuesta de inicio de sesión no corresponde a esta solicitud.");
  }
  const response = await oauth.authorizationCodeGrantRequest(as, client(config), oauth.None(), params, pending.redirectUri, pending.verifier, { [oauth.customFetch]: fetcher });
  return tokensOf(await oauth.processAuthorizationCodeResponse(as, client(config), response, { expectedNonce: pending.nonce, requireIdToken: true }));
}

/** New tokens from the refresh-token grant. Keeps `refreshToken` when the provider does not rotate it. */
export async function refreshTokens(as: oauth.AuthorizationServer, config: OidcConfig, refreshToken: string, fetcher: Fetcher): Promise<Tokens> {
  const response = await oauth.refreshTokenGrantRequest(as, client(config), oauth.None(), refreshToken, { [oauth.customFetch]: fetcher });
  const tokens = tokensOf(await oauth.processRefreshTokenResponse(as, client(config), response));
  return { ...tokens, refreshToken: tokens.refreshToken ?? refreshToken };
}

/** How long before the ID token's expiry it is renewed. */
export const RENEW_BEFORE_MS = 60_000;

export const renewAt = (expiresAt: number) => expiresAt - RENEW_BEFORE_MS;

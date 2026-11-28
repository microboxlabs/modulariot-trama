// "Sign in with ChatGPT" plan usage for locally hosted apps, as documented at
// https://developers.openai.com/siwc/token-sharing-open-source/sign-in
import * as oauth from "oauth4webapi";

export const SIWC = {
  issuer: "https://auth.openai.com",
  authorize: "https://auth.openai.com/api/accounts/authorize",
  token: "https://auth.openai.com/api/accounts/oauth/token",
  jwks: "https://auth.openai.com/.well-known/jwks.json",
  resource: "https://api.openai.com/v1",
  registrationClientId: "dynamic_agent_client",
  callbackPath: "/auth/callback",
  scopes: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
  planScope: "chatgpt.tokens.use.direct",
} as const;

export const authServer: oauth.AuthorizationServer = {
  issuer: SIWC.issuer,
  authorization_endpoint: SIWC.authorize,
  token_endpoint: SIWC.token,
  jwks_uri: SIWC.jwks,
};

export interface SiwcRequest {
  url: string;
  state: string;
  nonce: string;
  verifier: string;
  redirectUri: string;
  clientId: string;
}

/** Authorization URL for a first registration (no saved client id) or a reauthorization. */
export async function buildSiwcRequest(opts: {
  port: number;
  hostId: string;
  appName: string;
  savedClientId?: string;
}): Promise<SiwcRequest> {
  const verifier = oauth.generateRandomCodeVerifier();
  const state = oauth.generateRandomState();
  const nonce = oauth.generateRandomNonce();
  const redirectUri = `http://127.0.0.1:${opts.port}${SIWC.callbackPath}`;
  const clientId = opts.savedClientId ?? SIWC.registrationClientId;
  const url = new URL(SIWC.authorize);
  const p = url.searchParams;
  p.set("client_id", clientId);
  p.set("ext_agent_host_id", opts.hostId);
  if (!opts.savedClientId) p.set("agent_name_hint", opts.appName);
  p.set("response_type", "code");
  p.set("redirect_uri", redirectUri);
  p.set("scope", SIWC.scopes);
  p.set("resource", SIWC.resource);
  p.set("state", state);
  p.set("nonce", nonce);
  p.set("code_challenge_method", "S256");
  p.set("code_challenge", await oauth.calculatePKCECodeChallenge(verifier));
  return { url: url.toString(), state, nonce, verifier, redirectUri, clientId };
}

/** The client id the token exchange must use: the one issued in the callback, or the saved one. */
export function issuedClientId(callback: URL, req: SiwcRequest): string {
  const issued = callback.searchParams.get("client_id");
  if (req.clientId === SIWC.registrationClientId) {
    if (!issued) throw new Error("OpenAI no entregó un identificador de cliente.");
    return issued;
  }
  if (issued && issued !== req.clientId) throw new Error("OpenAI devolvió un cliente distinto al registrado.");
  return req.clientId;
}

export function grantsPlanUsage(scope: string | undefined): boolean {
  return (scope ?? "").split(/\s+/).includes(SIWC.planScope);
}

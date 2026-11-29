// The platform CLI handoff used by the miot CLI (packages/miot-auth browserLogin
// without a client id): open <login>?redirect_uri=<loopback>&state=…, receive
// ?code=…&state=… on the loopback, POST {code, redirect_uri, state} to <token>.
import { decodeJwt } from "jose";

export interface AuthConfig {
  baseUrl: string;
  loginUrl: string;
  tokenUrl: string;
}

export interface Session {
  baseUrl: string;
  accessToken: string;
  organizationId?: string;
}

export interface Identity {
  /** The token's `sub`. */
  subject?: string;
  name: string;
  email?: string;
  organization?: string;
  expiresAt?: number;
}

export function authConfig(env: {
  MIOT_BASE_URL?: string;
  MIOT_LOGIN_URL?: string;
  MIOT_OAUTH_TOKEN_URL?: string;
}): AuthConfig | null {
  const baseUrl = env.MIOT_BASE_URL?.trim();
  if (!baseUrl) return null;
  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return {
    baseUrl,
    loginUrl: env.MIOT_LOGIN_URL?.trim() || new URL("/app/cli/auth/login", base).toString(),
    tokenUrl: env.MIOT_OAUTH_TOKEN_URL?.trim() || new URL("/app/api/cli/auth/token", base).toString(),
  };
}

export function randomState(bytes = 32): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...buf)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function buildLoginUrl(loginUrl: string, redirectUri: string, state: string): string {
  const url = new URL(loginUrl);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  return url.toString();
}

/** Returns the one-time code from the loopback callback URL, or throws. */
export function readCallback(callbackUrl: string, expectedState: string): string {
  const params = new URL(callbackUrl).searchParams;
  const error = params.get("error");
  if (error) throw new Error(params.get("error_description") ?? error);
  if (params.get("state") !== expectedState) {
    throw new Error("La respuesta de inicio de sesión no corresponde a esta solicitud.");
  }
  const code = params.get("code");
  if (!code) throw new Error("La respuesta de inicio de sesión no trae un código.");
  return code;
}

export function tokenRequest(code: string, redirectUri: string, state: string): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, redirect_uri: redirectUri, state }),
  };
}

interface TokenResponse {
  access_token?: string;
  organization_id?: string;
  organizationId?: string;
  error?: string;
  error_description?: string;
}

export async function readTokenResponse(res: Response, baseUrl: string): Promise<Session> {
  const body = (await res.json().catch(() => ({}))) as TokenResponse;
  if (!res.ok) {
    if (body.error === "invalid_grant") throw new Error("El código de inicio de sesión venció. Intenta de nuevo.");
    throw new Error(body.error_description ?? body.error ?? `El servidor respondió ${res.status}.`);
  }
  if (!body.access_token) throw new Error("El servidor no entregó un token.");
  const organizationId = body.organization_id ?? body.organizationId;
  return { baseUrl, accessToken: body.access_token, ...(organizationId && { organizationId }) };
}

/** Display identity from the token claims. The token is not verified here; the server verifies it on use. */
export function identityOf(session: Session): Identity {
  let claims: Record<string, unknown> = {};
  try {
    claims = decodeJwt(session.accessToken);
  } catch {
    // an opaque token still identifies the organization
  }
  const str = (k: string) => (typeof claims[k] === "string" ? (claims[k] as string) : undefined);
  const email = str("email");
  const subject = str("sub");
  return {
    ...(subject && { subject }),
    name: str("name") ?? str("nickname") ?? email ?? "Sesión de ModularIoT",
    ...(email && { email }),
    ...(session.organizationId && { organization: session.organizationId }),
    ...(typeof claims.exp === "number" && { expiresAt: claims.exp * 1000 }),
  };
}

export const isExpired = (id: Identity, now = Date.now()) =>
  id.expiresAt !== undefined && id.expiresAt <= now;

export function parseSession(text: string | null): Session | null {
  if (!text) return null;
  try {
    const s = JSON.parse(text) as Partial<Session>;
    if (typeof s.accessToken !== "string" || typeof s.baseUrl !== "string") return null;
    return s as Session;
  } catch {
    return null;
  }
}

// Trama's own sign-in form on Auth0's Authentication API: the code e-mail is a plain POST and the passwordless
// OTP grant goes through oauth4webapi.
import { decodeJwt } from "jose";
import * as oauth from "oauth4webapi";
import { LOOPBACK_PORTS, OIDC_SCOPE, type Fetcher, type OidcConfig, type Tokens } from "./oidc";

export interface Connection {
  label: string;
  connection: string;
}

export interface FormConfig {
  /** Federated providers, one button each (`MIOT_OIDC_CONNECTIONS`, `Label:connection` pairs). */
  connections: Connection[];
  /** E-mail code sign-in (`MIOT_OIDC_PASSWORDLESS`). */
  code: boolean;
}

type Env = { MIOT_OIDC_CONNECTIONS?: string; MIOT_OIDC_PASSWORDLESS?: string };

export function parseConnections(raw: string | undefined): Connection[] {
  return (raw ?? "")
    .split(",")
    .map((pair) => {
      const at = pair.lastIndexOf(":");
      return at < 1 ? { label: "", connection: "" } : { label: pair.slice(0, at).trim(), connection: pair.slice(at + 1).trim() };
    })
    .filter((c) => c.label && /^[A-Za-z0-9_-]+$/.test(c.connection));
}

/** The form's configuration, or null when only the provider's hosted page is available. */
export function formConfig(env: Env): FormConfig | null {
  const connections = parseConnections(env.MIOT_OIDC_CONNECTIONS);
  const code = /^(1|true|on)$/i.test(env.MIOT_OIDC_PASSWORDLESS?.trim() ?? "");
  return connections.length || code ? { connections, code } : null;
}

export type Step = "codeStart" | "code";

export const OTP_GRANT = "http://auth0.com/oauth/grant-type/passwordless/otp";
export const UNREACHABLE = "No se pudo conectar con el servicio de inicio de sesión. Revisa tu conexión e intenta de nuevo.";

/** The provider's error: `error`/`error_description` on the token endpoint, `code`/`description` on the others. */
export interface ProviderError {
  status: number;
  code: string;
  description?: string;
}

export class AuthFailure extends Error {
  constructor(message: string, readonly reason?: ProviderError) {
    super(message);
  }
}

/** Every Spanish message of the form, by step and provider code. */
export function failureMessage(step: Step, e: ProviderError): string {
  const { code, status } = e;
  if (code === "too_many_attempts") return "Hubo demasiados intentos fallidos y la cuenta quedó bloqueada por un tiempo. Revisa tu correo para desbloquearla o intenta más tarde.";
  if (code === "unauthorized") return "Esta cuenta está bloqueada. Pide ayuda a quien administra tu organización.";
  if (code === "mfa_required" || code === "mfa_registration_required") return "Tu cuenta pide verificación en dos pasos, que Trama aún no admite.";
  if (code === "unauthorized_client" || code === "unsupported_grant_type") return "Esta forma de entrar no está habilitada todavía.";
  if (step === "code" && (code === "invalid_grant" || code === "access_denied")) return "El código no es válido o ya venció. Pide uno nuevo.";
  if (status === 429) return "Hiciste muchos intentos seguidos. Espera un momento y vuelve a intentarlo.";
  if (status === 0) return UNREACHABLE;
  return "No se pudo completar el inicio de sesión. Intenta de nuevo.";
}

function providerError(e: unknown): ProviderError {
  if (e instanceof oauth.ResponseBodyError) return { status: e.status, code: e.error, ...(e.error_description && { description: e.error_description }) };
  if (e instanceof oauth.OperationProcessingError) return { status: -1, code: "invalid_response" };
  return { status: 0, code: "unreachable" };
}

async function readError(res: Response): Promise<ProviderError> {
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const description = str(body.description) ?? str(body.error_description) ?? str(body.message);
  return { status: res.status, code: str(body.code) ?? str(body.error) ?? "http", ...(description && { description }) };
}

const origin = (config: OidcConfig) => new URL(config.issuer).origin;

async function post(config: OidcConfig, path: string, body: Record<string, unknown>, fetcher: Fetcher, step: Step): Promise<void> {
  let res: Response;
  try {
    res = await fetcher(origin(config) + path, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new AuthFailure(UNREACHABLE, { status: 0, code: "unreachable" });
  }
  if (!res.ok) {
    const reason = await readError(res);
    throw new AuthFailure(failureMessage(step, reason), reason);
  }
}

async function grant(as: oauth.AuthorizationServer, config: OidcConfig, grantType: string, params: Record<string, string>, fetcher: Fetcher, step: Step, scope: string): Promise<Tokens> {
  const client: oauth.Client = { client_id: config.clientId };
  try {
    const response = await oauth.genericTokenEndpointRequest(as, client, oauth.None(), grantType, { ...params, scope }, { [oauth.customFetch]: fetcher });
    const result = await oauth.processGenericTokenEndpointResponse(as, client, response);
    const claims = oauth.getValidatedIdTokenClaims(result);
    if (!result.id_token || !claims) throw new AuthFailure("El proveedor de identidad no entregó la sesión.");
    return { idToken: result.id_token, expiresAt: claims.exp * 1000, ...(result.refresh_token && { refreshToken: result.refresh_token }) };
  } catch (e) {
    if (e instanceof AuthFailure) throw e;
    const reason = providerError(e);
    throw new AuthFailure(failureMessage(step, reason), reason);
  }
}

export const startEmailCode = (config: OidcConfig, email: string, fetcher: Fetcher, scope = OIDC_SCOPE) =>
  post(config, "/passwordless/start", { client_id: config.clientId, connection: "email", email: email.trim(), send: "code", authParams: { scope } }, fetcher, "codeStart");

/** `redirect_uri` is required by the endpoint and must be a registered callback: the app's first loopback one by default. */
export const codeSignIn = (as: oauth.AuthorizationServer, config: OidcConfig, email: string, code: string, fetcher: Fetcher,
  { scope = OIDC_SCOPE, redirectUri = `http://127.0.0.1:${LOOPBACK_PORTS[0]}/callback` }: { scope?: string; redirectUri?: string } = {}) =>
  grant(as, config, OTP_GRANT, { username: email.trim(), otp: code.trim(), realm: "email", redirect_uri: redirectUri }, fetcher, "code", scope);

/** Database and e-mail code accounts whose ID token says the address is not confirmed yet. */
export function needsVerification(idToken: string): boolean {
  try {
    const claims = decodeJwt(idToken);
    return claims.email_verified === false && typeof claims.sub === "string" && /^(auth0|email)\|/.test(claims.sub);
  } catch {
    return false;
  }
}

/** One `@` with text before it, and a domain with a dot that is neither its first nor its last character. No whitespace. */
export function looksLikeEmail(v: string): boolean {
  const s = v.trim();
  if (/\s/.test(s)) return false;
  const parts = s.split("@");
  return parts.length === 2 && parts[0].length > 0 && parts[1].slice(1, -1).includes(".");
}

// Trama's own sign-in forms on Auth0's Authentication API: password-realm and passwordless OTP grants through
// oauth4webapi; sign-up, password reset and the code e-mail are plain POSTs. Passwords are never kept or logged.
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
  /** Database connection for e-mail and password (`MIOT_OIDC_DB_CONNECTION`); null hides the form. */
  realm: string | null;
  /** E-mail code sign-in (`MIOT_OIDC_PASSWORDLESS`). */
  code: boolean;
}

type Env = { MIOT_OIDC_CONNECTIONS?: string; MIOT_OIDC_DB_CONNECTION?: string; MIOT_OIDC_PASSWORDLESS?: string };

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
  const realm = env.MIOT_OIDC_DB_CONNECTION?.trim() || null;
  const code = /^(1|true|on)$/i.test(env.MIOT_OIDC_PASSWORDLESS?.trim() ?? "");
  return connections.length || realm || code ? { connections, realm, code } : null;
}

export type Step = "password" | "signup" | "reset" | "codeStart" | "code";

export const PASSWORD_GRANT = "http://auth0.com/oauth/grant-type/password-realm";
export const OTP_GRANT = "http://auth0.com/oauth/grant-type/passwordless/otp";
export const UNREACHABLE = "No se pudo conectar con el servicio de inicio de sesión. Revisa tu conexión e intenta de nuevo.";
export const RESET_SENT = "Si hay una cuenta con ese correo, te enviamos un enlace para crear una contraseña nueva.";

/** The provider's error: `error`/`error_description` on the token endpoint, `code`/`name`/`description`/`policy` on the others. */
export interface ProviderError {
  status: number;
  code: string;
  name?: string;
  description?: string;
  policy?: string;
}

export class AuthFailure extends Error {
  constructor(message: string, readonly reason?: ProviderError) {
    super(message);
  }
}

/** Every Spanish message of the forms, by step and provider code. */
export function failureMessage(step: Step, e: ProviderError): string {
  const { code, status } = e;
  if (code === "too_many_attempts") return "Hubo demasiados intentos fallidos y la cuenta quedó bloqueada por un tiempo. Revisa tu correo para desbloquearla o intenta más tarde.";
  if (code === "unauthorized") return "Esta cuenta está bloqueada. Pide ayuda a quien administra tu organización.";
  if (code === "password_leaked") return "Esa contraseña apareció en una filtración de datos. Revisa tu correo para crear una nueva.";
  if (code === "mfa_required" || code === "mfa_registration_required") return "Tu cuenta pide verificación en dos pasos, que Trama aún no admite.";
  if (code === "unauthorized_client" || code === "unsupported_grant_type") return "Esta forma de entrar no está habilitada todavía.";
  if (code === "invalid_grant" || code === "invalid_user_password" || code === "access_denied")
    return step === "code" ? "El código no es válido o ya venció. Pide uno nuevo." : "El correo o la contraseña no coinciden.";
  if (status === 429) return "Hiciste muchos intentos seguidos. Espera un momento y vuelve a intentarlo.";
  if (status === 0) return UNREACHABLE;
  return "No se pudo completar el inicio de sesión. Intenta de nuevo.";
}

export const WRONG_PASSWORD = "Contraseña incorrecta.";
const WRONG_CREDENTIALS = new Set(["invalid_grant", "invalid_user_password"]);
const ACCOUNT_EXISTS = new Set(["user_exists", "username_exists", "invalid_signup"]);

/** Sign-up refused the password: it is either the wrong password of an existing account or a new one below the policy. */
function policyMessage(e: ProviderError): string | null {
  const is = (...names: string[]) => names.includes(e.code) || (!!e.name && names.includes(e.name));
  let rule: string;
  if (is("PasswordDictionaryError", "password_dictionary_error")) rule = "elige una contraseña menos común.";
  else if (is("PasswordNoUserInfoError", "password_no_user_info_error")) rule = "elige una contraseña que no contenga tu nombre ni tu correo.";
  else if (is("invalid_password", "PasswordStrengthError", "password_strength_error"))
    rule = e.policy ? `la contraseña debe cumplir estos requisitos:\n${e.policy}` : "elige una contraseña más segura.";
  else return null;
  return `La contraseña no coincide. Si es la primera vez que entras, ${rule}`;
}

/** The error to show when sign-up after a refused sign-in fails too. */
function signUpFailure(refused: unknown, signInError: AuthFailure): unknown {
  const reason = refused instanceof AuthFailure ? refused.reason : undefined;
  if (!reason) return refused;
  if (ACCOUNT_EXISTS.has(reason.code)) return new AuthFailure(WRONG_PASSWORD, reason);
  const policy = policyMessage(reason);
  if (policy) return new AuthFailure(policy, reason);
  return reason.status === 0 || reason.status === 429 ? refused : signInError;
}

/** "Continuar" with e-mail and password: signs in, and creates the account when the provider does not accept those credentials. */
export async function signInOrSignUp(signIn: () => Promise<void>, signUp: () => Promise<void>): Promise<void> {
  try {
    await signIn();
    return;
  } catch (e) {
    if (!(e instanceof AuthFailure) || !WRONG_CREDENTIALS.has(e.reason?.code ?? "")) throw e;
    try {
      await signUp();
    } catch (error_) {
      throw signUpFailure(error_, e);
    }
  }
  await signIn();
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
  const policy = str(body.policy);
  const name = str(body.name);
  return { status: res.status, code: str(body.code) ?? str(body.error) ?? "http", ...(name && { name }), ...(description && { description }), ...(policy && { policy }) };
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

async function grant(as: oauth.AuthorizationServer, config: OidcConfig, grantType: string, params: Record<string, string>, fetcher: Fetcher, step: Step): Promise<Tokens> {
  const client: oauth.Client = { client_id: config.clientId };
  try {
    const response = await oauth.genericTokenEndpointRequest(as, client, oauth.None(), grantType, { ...params, scope: OIDC_SCOPE }, { [oauth.customFetch]: fetcher });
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

export const passwordSignIn = (as: oauth.AuthorizationServer, config: OidcConfig, realm: string, email: string, password: string, fetcher: Fetcher) =>
  grant(as, config, PASSWORD_GRANT, { username: email.trim(), password, realm }, fetcher, "password");

export const signUp = (config: OidcConfig, realm: string, email: string, password: string, fetcher: Fetcher) =>
  post(config, "/dbconnections/signup", { client_id: config.clientId, email: email.trim(), password, connection: realm }, fetcher, "signup");

export const requestPasswordReset = (config: OidcConfig, realm: string, email: string, fetcher: Fetcher) =>
  post(config, "/dbconnections/change_password", { client_id: config.clientId, email: email.trim(), connection: realm }, fetcher, "reset");

export const startEmailCode = (config: OidcConfig, email: string, fetcher: Fetcher) =>
  post(config, "/passwordless/start", { client_id: config.clientId, connection: "email", email: email.trim(), send: "code", authParams: { scope: OIDC_SCOPE } }, fetcher, "codeStart");

/** `redirect_uri` is required by the endpoint; it is one of the registered loopback callbacks. */
export const codeSignIn = (as: oauth.AuthorizationServer, config: OidcConfig, email: string, code: string, fetcher: Fetcher) =>
  grant(as, config, OTP_GRANT, { username: email.trim(), otp: code.trim(), realm: "email", redirect_uri: `http://127.0.0.1:${LOOPBACK_PORTS[0]}/callback` }, fetcher, "code");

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

import { describe, expect, it, vi } from "vitest";
import { AuthFailure, codeSignIn, failureMessage, formConfig, needsVerification, OTP_GRANT, PASSWORD_GRANT, parseConnections, passwordSignIn, requestPasswordReset, signInOrSignUp, signUp, startEmailCode, UNREACHABLE, WRONG_PASSWORD } from "./auth0";
import { authorizationUrl, newPending, type Fetcher } from "./oidc";

const config = { issuer: "https://id.example.com/", clientId: "trama-desktop" };
const as = { issuer: config.issuer, authorization_endpoint: "https://id.example.com/authorize", token_endpoint: "https://id.example.com/oauth/token" };
const b64 = (v: unknown) => btoa(JSON.stringify(v)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const now = () => Math.floor(Date.now() / 1000);
const idToken = (claims: Record<string, unknown> = {}) =>
  `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: config.issuer, aud: config.clientId, sub: "auth0|u-1", email: "ana@example.com", email_verified: true, iat: now(), exp: now() + 600, ...claims })}.c2ln`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const PASSWORD = "Contraseña-Secreta-123";

function recorder(reply: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return reply();
  }) as unknown as Fetcher;
  const form = (i = 0) => Object.fromEntries(new URLSearchParams(String(calls[i].init.body)));
  const body = (i = 0) => JSON.parse(String(calls[i].init.body)) as Record<string, unknown>;
  return { fetcher, calls, form, body };
}

const tokens = () => json({ access_token: "a", token_type: "Bearer", id_token: idToken(), refresh_token: "R-1" });

describe("configuration", () => {
  it("reads the provider buttons, the database connection and the code switch", () => {
    expect(parseConnections("Google:google-oauth2, Microsoft:windowslive ,bad,Sin nombre:,X:no válido")).toEqual([
      { label: "Google", connection: "google-oauth2" },
      { label: "Microsoft", connection: "windowslive" },
    ]);
    expect(formConfig({ MIOT_OIDC_DB_CONNECTION: "Username-Password" })).toEqual({ connections: [], realm: "Username-Password", code: false });
    expect(formConfig({ MIOT_OIDC_PASSWORDLESS: "true" })?.code).toBe(true);
    expect(formConfig({ MIOT_OIDC_PASSWORDLESS: "no" })).toBeNull();
    expect(formConfig({})).toBeNull();
  });

  it("sends a federated button straight to its provider", async () => {
    const p = await newPending("http://127.0.0.1:47631/callback");
    const url = authorizationUrl(as, config, { ...p, connection: "google-oauth2" });
    expect(url.searchParams.get("connection")).toBe("google-oauth2");
    expect(authorizationUrl(as, config, p).searchParams.has("connection")).toBe(false);
  });
});

describe("e-mail and password", () => {
  it("uses the password-realm grant as a public client and returns the session", async () => {
    const r = recorder(tokens);
    const t = await passwordSignIn(as, config, "Username-Password", " ana@example.com ", PASSWORD, r.fetcher);
    expect(t.refreshToken).toBe("R-1");
    expect(r.calls[0].url).toBe(as.token_endpoint);
    expect(r.form()).toEqual({ grant_type: PASSWORD_GRANT, username: "ana@example.com", password: PASSWORD, realm: "Username-Password", scope: "openid profile email offline_access", client_id: "trama-desktop" });
    expect(String(r.calls[0].init.body)).not.toContain("client_secret");
  });

  it("maps wrong credentials, too many attempts and a blocked user, never echoing the password", async () => {
    for (const [reply, message] of [
      [{ error: "invalid_grant", error_description: "Wrong email or password." }, /no coinciden/],
      [{ error: "too_many_attempts", error_description: "Your account has been blocked" }, /demasiados intentos/],
      [{ error: "unauthorized", error_description: "user is blocked" }, /bloqueada\. Pide ayuda/],
      [{ error: "unauthorized_client", error_description: "Grant type not allowed" }, /no está habilitada/],
    ] as const) {
      const r = recorder(() => json(reply, 403));
      const err = await passwordSignIn(as, config, "db", "ana@example.com", PASSWORD, r.fetcher).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AuthFailure);
      expect((err as Error).message).toMatch(message);
      expect((err as Error).message).not.toContain(PASSWORD);
    }
    const offline = recorder(() => Promise.reject(new TypeError("offline")));
    await expect(passwordSignIn(as, config, "db", "a@example.com", PASSWORD, offline.fetcher)).rejects.toThrow(UNREACHABLE);
  });

  it("signs up at the database connection", async () => {
    const r = recorder(() => json({ _id: "u-1", email: "ana@example.com", email_verified: false }));
    await signUp(config, "db", "ana@example.com", PASSWORD, r.fetcher);
    expect(r.calls[0].url).toBe("https://id.example.com/dbconnections/signup");
    expect(r.body()).toEqual({ client_id: "trama-desktop", email: "ana@example.com", password: PASSWORD, connection: "db" });
  });

  it("asks the provider to e-mail a password reset link", async () => {
    const r = recorder(() => new Response("We've just sent you an email to reset your password.", { status: 200 }));
    await requestPasswordReset(config, "db", "ana@example.com", r.fetcher);
    expect(r.calls[0].url).toBe("https://id.example.com/dbconnections/change_password");
    expect(r.body()).toEqual({ client_id: "trama-desktop", email: "ana@example.com", connection: "db" });
  });
});

describe("Continuar with e-mail and password", () => {
  const WRONG = () => json({ error: "invalid_grant", error_description: "Wrong email or password." }, 403);
  const policy = "* Al menos 8 caracteres\n* Letras y números";

  /** The token endpoint and the sign-up endpoint answer from their own queues; every call is recorded in order. */
  function provider(token: (() => Response | Promise<Response>)[], signup: (() => Response | Promise<Response>)[] = []) {
    const calls: string[] = [];
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const isSignup = String(url).endsWith("/dbconnections/signup");
      calls.push(isSignup ? "signup" : "token");
      const next = (isSignup ? signup : token).shift();
      if (!next) throw new Error(`unexpected call to ${String(url)}`);
      return next();
    }) as unknown as Fetcher;
    const run = () => signInOrSignUp(
      async () => void (await passwordSignIn(as, config, "db", "ana@example.com", PASSWORD, fetcher)),
      () => signUp(config, "db", "ana@example.com", PASSWORD, fetcher),
    );
    return { calls, run };
  }

  it("signs in a known account without trying to create it", async () => {
    const p = provider([tokens]);
    await p.run();
    expect(p.calls).toEqual(["token"]);
  });

  it("creates the account when the credentials are not accepted, then signs in", async () => {
    const p = provider([WRONG, tokens], [() => json({ _id: "u-1", email: "ana@example.com", email_verified: false })]);
    await p.run();
    expect(p.calls).toEqual(["token", "signup", "token"]);
  });

  it("says the password is wrong when the account already exists", async () => {
    for (const exists of [
      { name: "BadRequestError", code: "user_exists", description: "The user already exists.", statusCode: 400 },
      { name: "BadRequestError", code: "invalid_signup", description: "Invalid sign up", statusCode: 400 },
    ]) {
      const p = provider([WRONG], [() => json(exists, 400)]);
      await expect(p.run()).rejects.toThrow(WRONG_PASSWORD);
      expect(p.calls).toEqual(["token", "signup"]);
    }
  });

  it("covers both cases when sign-up refuses the password, with the provider's policy text", async () => {
    const weak = provider([WRONG], [() => json({ name: "PasswordStrengthError", code: "invalid_password", description: { rules: [] }, policy, statusCode: 400 }, 400)]);
    const err = (await weak.run().catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(AuthFailure);
    expect(err.message).toBe(`La contraseña no coincide. Si es la primera vez que entras, la contraseña debe cumplir estos requisitos:\n${policy}`);
    expect(err.message).not.toContain(PASSWORD);
    for (const [body, text] of [
      [{ name: "PasswordDictionaryError", code: "invalid_password", statusCode: 400 }, /no coincide.*menos común/],
      [{ name: "PasswordNoUserInfoError", code: "invalid_password", statusCode: 400 }, /no coincide.*tu nombre ni tu correo/],
      [{ name: "PasswordStrengthError", code: "invalid_password", statusCode: 400 }, /no coincide.*más segura/],
    ] as const) {
      await expect(provider([WRONG], [() => json(body, 400)]).run()).rejects.toThrow(text);
    }
  });

  it("keeps the sign-in message for blocked accounts and network failures, without creating anything", async () => {
    const blocked = provider([() => json({ error: "too_many_attempts", error_description: "blocked" }, 429)]);
    await expect(blocked.run()).rejects.toThrow(/demasiados intentos/);
    expect(blocked.calls).toEqual(["token"]);
    const offline = provider([() => Promise.reject(new TypeError("offline"))]);
    await expect(offline.run()).rejects.toThrow(UNREACHABLE);
    expect(offline.calls).toEqual(["token"]);
  });

  it("reports a sign-up network failure as such and any other sign-up failure as the sign-in one", async () => {
    await expect(provider([WRONG], [() => Promise.reject(new TypeError("offline"))]).run()).rejects.toThrow(UNREACHABLE);
    await expect(provider([WRONG], [() => json({ code: "unauthorized", description: "Public signup is disabled" }, 403)]).run()).rejects.toThrow(/no coinciden/);
  });
});

describe("code by e-mail", () => {
  it("starts with send=code and signs in with the passwordless OTP grant", async () => {
    const start = recorder(() => json({ _id: "x", email: "ana@example.com" }));
    await startEmailCode(config, "ana@example.com", start.fetcher);
    expect(start.calls[0].url).toBe("https://id.example.com/passwordless/start");
    expect(start.body()).toEqual({ client_id: "trama-desktop", connection: "email", email: "ana@example.com", send: "code", authParams: { scope: "openid profile email offline_access" } });
    const r = recorder(tokens);
    await codeSignIn(as, config, "ana@example.com", " 123456 ", r.fetcher);
    expect(r.form()).toEqual({ grant_type: OTP_GRANT, username: "ana@example.com", otp: "123456", realm: "email", redirect_uri: "http://127.0.0.1:47631/callback", scope: "openid profile email offline_access", client_id: "trama-desktop" });
  });

  it("maps a wrong or expired code and a rate limit", async () => {
    const wrong = recorder(() => json({ error: "invalid_grant", error_description: "Wrong email or verification code." }, 403));
    await expect(codeSignIn(as, config, "a@example.com", "1", wrong.fetcher)).rejects.toThrow(/código no es válido/);
    const limited = recorder(() => json({ error: "too_many_requests" }, 429));
    await expect(startEmailCode(config, "a@example.com", limited.fetcher)).rejects.toThrow(/Espera un momento/);
  });
});

describe("messages and verification", () => {
  it("keeps one message per case and step", () => {
    expect(failureMessage("password", { status: 403, code: "mfa_required" })).toMatch(/dos pasos/);
    expect(failureMessage("password", { status: 400, code: "password_leaked" })).toMatch(/filtración/);
    expect(failureMessage("password", { status: 0, code: "unreachable" })).toBe(UNREACHABLE);
  });

  it("asks database and code accounts with an unconfirmed address to confirm it", () => {
    expect(needsVerification(idToken({ email_verified: false }))).toBe(true);
    expect(needsVerification(idToken({ email_verified: false, sub: "email|abc" }))).toBe(true);
    expect(needsVerification(idToken({ email_verified: false, sub: "google-oauth2|1" }))).toBe(false);
    expect(needsVerification(idToken())).toBe(false);
    expect(needsVerification("no-es-un-jwt")).toBe(false);
  });
});

import { UnsecuredJWT } from "jose";
import { describe, expect, it } from "vitest";
import {
  authConfig,
  buildLoginUrl,
  identityOf,
  isExpired,
  parseSession,
  randomState,
  readCallback,
  readTokenResponse,
  tokenRequest,
} from "./handoff";

const BASE = "https://platform.example.test";

describe("authConfig", () => {
  it("is null without a base URL", () => {
    expect(authConfig({})).toBeNull();
    expect(authConfig({ MIOT_BASE_URL: "  " })).toBeNull();
  });

  it("derives the CLI handoff endpoints like miot-auth does", () => {
    expect(authConfig({ MIOT_BASE_URL: `${BASE}/some/path` })).toEqual({
      baseUrl: `${BASE}/some/path`,
      loginUrl: `${BASE}/app/cli/auth/login`,
      tokenUrl: `${BASE}/app/api/cli/auth/token`,
    });
  });

  it("takes explicit overrides", () => {
    const c = authConfig({
      MIOT_BASE_URL: BASE,
      MIOT_LOGIN_URL: "https://login.example.test/x",
      MIOT_OAUTH_TOKEN_URL: "https://login.example.test/t",
    });
    expect(c?.loginUrl).toBe("https://login.example.test/x");
    expect(c?.tokenUrl).toBe("https://login.example.test/t");
  });
});

describe("login URL", () => {
  it("carries the loopback redirect and the state", () => {
    const url = new URL(buildLoginUrl(`${BASE}/app/cli/auth/login`, "http://127.0.0.1:53111/callback", "s1"));
    expect(url.origin + url.pathname).toBe(`${BASE}/app/cli/auth/login`);
    expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:53111/callback");
    expect(url.searchParams.get("state")).toBe("s1");
  });

  it("uses unguessable URL-safe states", () => {
    const a = randomState();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomState()).not.toBe(a);
  });
});

describe("readCallback", () => {
  const cb = (q: string) => `http://127.0.0.1:53111/callback?${q}`;

  it("returns the code when the state matches", () => {
    expect(readCallback(cb("state=s1&code=c1"), "s1")).toBe("c1");
  });

  it("rejects a foreign state", () => {
    expect(() => readCallback(cb("state=other&code=c1"), "s1")).toThrow(/no corresponde/);
  });

  it("surfaces the platform error", () => {
    expect(() =>
      readCallback(cb("state=s1&error=access_denied&error_description=Could+not+resolve+active+organization."), "s1"),
    ).toThrow("Could not resolve active organization.");
  });

  it("rejects a callback without a code", () => {
    expect(() => readCallback(cb("state=s1"), "s1")).toThrow(/código/);
  });
});

describe("token exchange", () => {
  it("posts code, redirect_uri and state as JSON", () => {
    const req = tokenRequest("c1", "http://127.0.0.1:1/callback", "s1");
    expect(req.method).toBe("POST");
    expect(JSON.parse(req.body as string)).toEqual({
      code: "c1",
      redirect_uri: "http://127.0.0.1:1/callback",
      state: "s1",
    });
  });

  it("reads the token and organization", async () => {
    const res = new Response(
      JSON.stringify({ access_token: "t", token_type: "Bearer", organization_id: "acme" }),
      { status: 200 },
    );
    expect(await readTokenResponse(res, BASE)).toEqual({
      baseUrl: BASE,
      accessToken: "t",
      organizationId: "acme",
    });
  });

  it("reports the server error description", async () => {
    const res = new Response(
      JSON.stringify({ error: "invalid_grant", error_description: "The CLI login code is invalid or expired." }),
      { status: 400 },
    );
    await expect(readTokenResponse(res, BASE)).rejects.toThrow("venció");
    const other = new Response(JSON.stringify({ error: "invalid_request", error_description: "state is required." }), {
      status: 400,
    });
    await expect(readTokenResponse(other, BASE)).rejects.toThrow("state is required.");
  });
});

describe("identityOf", () => {
  const token = (claims: Record<string, unknown>, exp?: number) => {
    const jwt = new UnsecuredJWT(claims);
    if (exp) jwt.setExpirationTime(exp);
    return jwt.encode();
  };

  it("reads name, email and expiry from the ID token", () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const id = identityOf({
      baseUrl: BASE,
      accessToken: token({ sub: "auth0|ana", name: "Ana Pérez", email: "ana@example.test" }, exp),
      organizationId: "acme",
    });
    expect(id).toEqual({ subject: "auth0|ana", name: "Ana Pérez", email: "ana@example.test", organization: "acme", expiresAt: exp * 1000 });
    expect(isExpired(id)).toBe(false);
    expect(isExpired(id, exp * 1000)).toBe(true);
  });

  it("falls back to the email and tolerates opaque tokens", () => {
    expect(identityOf({ baseUrl: BASE, accessToken: token({ email: "b@example.test" }) }).name).toBe("b@example.test");
    expect(identityOf({ baseUrl: BASE, accessToken: "opaque" })).toEqual({ name: "Sesión de ModularIoT" });
  });
});

describe("parseSession", () => {
  it("accepts a stored session and rejects anything else", () => {
    expect(parseSession(JSON.stringify({ baseUrl: BASE, accessToken: "t" }))).toEqual({ baseUrl: BASE, accessToken: "t" });
    expect(parseSession(null)).toBeNull();
    expect(parseSession("{")).toBeNull();
    expect(parseSession(JSON.stringify({ baseUrl: BASE }))).toBeNull();
  });
});

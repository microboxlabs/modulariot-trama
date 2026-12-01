import { describe, expect, it, vi } from "vitest";
import { authMode } from "./useAuth";
import { authorizationUrl, discover, LOOPBACK_PORTS, newPending, oidcConfig, openLoopback, PORTS_BUSY, redeemCallback, refreshTokens, renewAt, type Fetcher } from "./oidc";

const config = { issuer: "https://id.example.com/", clientId: "trama-desktop" };
const as = { issuer: config.issuer, authorization_endpoint: "https://id.example.com/authorize", token_endpoint: "https://id.example.com/oauth/token" };
const b64 = (v: unknown) => btoa(JSON.stringify(v)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const now = () => Math.floor(Date.now() / 1000);
const idToken = (claims: Record<string, unknown>) =>
  `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: config.issuer, aud: config.clientId, sub: "u-1", email: "ana@example.com", iat: now(), exp: now() + 600, ...claims })}.c2ln`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function recorder(reply: () => Response) {
  const calls: { url: string; body: URLSearchParams }[] = [];
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: new URLSearchParams(String(init?.body ?? "")) });
    return reply();
  }) as unknown as Fetcher;
  return { fetcher, calls };
}

describe("configuration", () => {
  it("needs both the issuer and the client id", () => {
    expect(oidcConfig({ MIOT_OIDC_ISSUER: " https://id.example.com/ ", MIOT_OIDC_CLIENT_ID: "c" })).toEqual({ issuer: "https://id.example.com/", clientId: "c" });
    expect(oidcConfig({ MIOT_OIDC_ISSUER: "https://id.example.com/" })).toBeNull();
    expect(oidcConfig({ MIOT_OIDC_CLIENT_ID: "c" })).toBeNull();
  });

  it("uses OIDC on the desktop only and keeps the handoff otherwise", () => {
    const both = { MIOT_BASE_URL: "https://app.example.com", MIOT_OIDC_ISSUER: config.issuer, MIOT_OIDC_CLIENT_ID: "c" };
    expect(authMode(both, true)?.kind).toBe("oidc");
    expect(authMode(both, false)?.kind).toBe("handoff");
    expect(authMode({ MIOT_BASE_URL: "https://app.example.com" }, true)?.kind).toBe("handoff");
    expect(authMode({}, true)).toBeNull();
  });
});

describe("loopback port", () => {
  it("asks the plugin for the three registered ports and builds the callback from the one it bound", async () => {
    const start = vi.fn(async () => 47632);
    expect(await openLoopback(start, "<html></html>")).toEqual({ port: 47632, redirectUri: "http://127.0.0.1:47632/callback" });
    expect(start).toHaveBeenCalledWith({ ports: [47631, 47632, 47633], response: "<html></html>" });
    expect(LOOPBACK_PORTS).toEqual([47631, 47632, 47633]);
  });

  it("says so in Spanish when none is free, or a port outside the list comes back", async () => {
    await expect(openLoopback(async () => { throw new Error("Address already in use"); }, "")).rejects.toThrow(PORTS_BUSY);
    await expect(openLoopback(async () => 51000, "")).rejects.toThrow(PORTS_BUSY);
  });
});

describe("authorization request", () => {
  it("carries PKCE S256, state, nonce, the scopes and the loopback redirect", async () => {
    const p = await newPending("http://127.0.0.1:47631/callback");
    const url = authorizationUrl(as, config, { ...p, signup: false });
    const q = url.searchParams;
    expect(url.origin + url.pathname).toBe("https://id.example.com/authorize");
    expect(q.get("client_id")).toBe("trama-desktop");
    expect(q.get("response_type")).toBe("code");
    expect(q.get("redirect_uri")).toBe("http://127.0.0.1:47631/callback");
    expect(q.get("scope")).toBe("openid profile email offline_access");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("code_challenge")).toBe(p.challenge);
    expect(p.challenge).not.toBe(p.verifier);
    expect(q.get("state")).toBe(p.state);
    expect(q.get("nonce")).toBe(p.nonce);
    expect(q.has("screen_hint")).toBe(false);
    const other = await newPending("x");
    expect(other.state).not.toBe(p.state);
    expect(other.nonce).not.toBe(p.nonce);
  });

  it("opens the sign-up screen for Crear cuenta", async () => {
    const p = await newPending("http://127.0.0.1:47631/callback");
    expect(authorizationUrl(as, config, { ...p, signup: true }).searchParams.get("screen_hint")).toBe("signup");
  });

  it("reads the endpoints by discovery through the given fetch", async () => {
    const { fetcher, calls } = recorder(() => json(as));
    expect((await discover(config, fetcher)).token_endpoint).toBe(as.token_endpoint);
    expect(calls[0].url).toBe("https://id.example.com/.well-known/openid-configuration");
  });
});

describe("callback", () => {
  const pending = { verifier: "v".repeat(43), state: "S-1", nonce: "N-1", redirectUri: "http://127.0.0.1:47631/callback" };

  it("redeems the code with the verifier and returns the checked ID token and the refresh token", async () => {
    const { fetcher, calls } = recorder(() => json({ access_token: "opaque", token_type: "Bearer", id_token: idToken({ nonce: "N-1" }), refresh_token: "R-1" }));
    const t = await redeemCallback(as, config, `${pending.redirectUri}?code=C-1&state=S-1`, pending, fetcher);
    expect(t.refreshToken).toBe("R-1");
    expect(t.expiresAt).toBeGreaterThan(Date.now() + 590_000);
    expect(calls[0].url).toBe(as.token_endpoint);
    expect(Object.fromEntries(calls[0].body)).toMatchObject({ grant_type: "authorization_code", code: "C-1", code_verifier: pending.verifier, redirect_uri: pending.redirectUri, client_id: "trama-desktop" });
  });

  it("refuses another state without calling the provider", async () => {
    const { fetcher } = recorder(() => json({}));
    await expect(redeemCallback(as, config, `${pending.redirectUri}?code=C-1&state=otro`, pending, fetcher)).rejects.toThrow("no corresponde");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("passes on the provider's refusal", async () => {
    const { fetcher } = recorder(() => json({}));
    await expect(redeemCallback(as, config, `${pending.redirectUri}?error=access_denied&error_description=Sin%20permiso&state=S-1`, pending, fetcher)).rejects.toThrow("Sin permiso");
  });

  it("refuses a wrong nonce, another audience and an expired ID token", async () => {
    for (const claims of [{ nonce: "otro" }, { nonce: "N-1", aud: "otra-app" }, { nonce: "N-1", exp: now() - 3600 }]) {
      const { fetcher } = recorder(() => json({ access_token: "a", token_type: "Bearer", id_token: idToken(claims) }));
      await expect(redeemCallback(as, config, `${pending.redirectUri}?code=C&state=S-1`, pending, fetcher)).rejects.toThrow();
    }
  });
});

describe("refresh", () => {
  it("sends the refresh-token grant and keeps the old refresh token when it is not rotated", async () => {
    const { fetcher, calls } = recorder(() => json({ access_token: "a", token_type: "Bearer", id_token: idToken({}) }));
    const t = await refreshTokens(as, config, "R-1", fetcher);
    expect(Object.fromEntries(calls[0].body)).toMatchObject({ grant_type: "refresh_token", refresh_token: "R-1", client_id: "trama-desktop" });
    expect(t.refreshToken).toBe("R-1");
    expect(t.idToken.split(".")).toHaveLength(3);
  });

  it("takes a rotated refresh token and fails on invalid_grant", async () => {
    const rotated = recorder(() => json({ access_token: "a", token_type: "Bearer", id_token: idToken({}), refresh_token: "R-2" }));
    expect((await refreshTokens(as, config, "R-1", rotated.fetcher)).refreshToken).toBe("R-2");
    const refused = recorder(() => json({ error: "invalid_grant" }, 400));
    await expect(refreshTokens(as, config, "R-1", refused.fetcher)).rejects.toThrow();
  });

  it("renews a minute before the ID token expires", () => {
    expect(renewAt(1_000_000)).toBe(940_000);
  });
});

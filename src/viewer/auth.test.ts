import { afterEach, describe, expect, it } from "vitest";
import { forgetToken, idTokenSession, keepToken, viewerToken } from "./auth";

const as = { issuer: "https://id.example.com/", token_endpoint: "https://id.example.com/oauth/token" };
const client = { client_id: "visor" };
const b64 = (v: unknown) => btoa(JSON.stringify(v)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function tokenResponse(claims: Record<string, unknown>): Response {
  const now = Math.floor(Date.now() / 1000);
  const idToken = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: as.issuer, aud: "visor", sub: "u-1", iat: now, exp: now + 600, ...claims })}.c2ln`;
  return new Response(JSON.stringify({ access_token: "opaque", token_type: "Bearer", expires_in: 86400, id_token: idToken }), { status: 200, headers: { "content-type": "application/json" } });
}

describe("viewer ID token", () => {
  afterEach(forgetToken);

  it("keeps the ID token until its exp", async () => {
    const s = await idTokenSession(as, client, tokenResponse({ nonce: "N-1" }), "N-1");
    expect(s.idToken.split(".")).toHaveLength(3);
    expect(s.expiresAt).toBeGreaterThan(Date.now() + 590_000);
    expect(s.expiresAt).toBeLessThan(Date.now() + 610_000);
  });

  it("refuses a wrong or missing nonce, another audience and an expired token", async () => {
    await expect(idTokenSession(as, client, tokenResponse({ nonce: "otro" }), "N-1")).rejects.toThrow(/nonce/);
    await expect(idTokenSession(as, client, tokenResponse({}), "N-1")).rejects.toThrow(/nonce/);
    await expect(idTokenSession(as, client, tokenResponse({ nonce: "N-1", aud: "otra-app" }), "N-1")).rejects.toThrow(/aud/);
    await expect(idTokenSession(as, client, tokenResponse({ nonce: "N-1", exp: Math.floor(Date.now() / 1000) - 3600 }), "N-1")).rejects.toThrow(/exp/);
  });

  it("stops sending the token shortly before it expires", () => {
    const now = Date.now();
    keepToken("T", now + 60_000);
    expect(viewerToken(now)).toBe("T");
    expect(viewerToken(now + 56_000)).toBeNull();
    forgetToken();
    expect(viewerToken(now)).toBeNull();
  });
});

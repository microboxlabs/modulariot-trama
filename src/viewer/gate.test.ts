import { describe, expect, it } from "vitest";
import { ShareError } from "../sharing/api";
import { authorizationUrl, logoutUrl } from "./auth";
import { gateOf, gateOfEnd, shareIdOf, signInStep } from "./gate";

const oidc = { devAuth: false, login: { issuer: "https://id.example.com/", clientId: "visor", scope: "openid profile email" } };
const dev = { devAuth: true, login: null };

describe("viewer gate", () => {
  it("reads the share id from the path", () => {
    expect(shareIdOf("/0123456789abcdefABCDEF")).toBe("0123456789abcdefABCDEF");
    for (const p of ["/", "/abc", "/0123456789abcdefABCDE!", "/api/info"]) expect(shareIdOf(p)).toBeNull();
  });

  it("asks to sign in on 401 with the configured method, and tells 403 and 404 apart", () => {
    expect(gateOf(new ShareError(401, "unauthenticated", "x"), oidc)).toEqual({ kind: "signIn", method: "oidc" });
    expect(gateOf(new ShareError(401, "unauthenticated", "x"), dev)).toEqual({ kind: "signIn", method: "dev" });
    expect(gateOf(new ShareError(401, "unauthenticated", "x"), null)).toEqual({ kind: "signIn", method: "none" });
    expect(gateOf(new ShareError(403, "forbidden", "x"), oidc).kind).toBe("forbidden");
    expect(gateOf(new ShareError(404, "not_found", "x"), oidc).kind).toBe("notFound");
    expect(gateOf(new ShareError(0, "unreachable", "Sin red"), oidc)).toEqual({ kind: "error", message: "Sin red" });
  });

  it("turns a feed's end into what the viewer shows", () => {
    expect(gateOfEnd("unpublished", oidc)).toEqual({ kind: "ended", reason: "unpublished" });
    expect(gateOfEnd("access", oidc).kind).toBe("forbidden");
    expect(gateOfEnd("expired", oidc)).toEqual({ kind: "signIn", method: "oidc", expired: true });
    expect(gateOfEnd("unverified", oidc)).toEqual({ kind: "unverified" });
  });

  it("builds an authorization code request with PKCE and a nonce, without an API audience", () => {
    const as = { authorization_endpoint: "https://id.example.com/authorize" };
    const url = authorizationUrl(as, oidc.login, "https://visor.example.com/auth/callback", { challenge: "CH", state: "ST", nonce: "NO", silent: false });
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "visor", redirect_uri: "https://visor.example.com/auth/callback", response_type: "code", scope: "openid profile email",
      code_challenge: "CH", code_challenge_method: "S256", state: "ST", nonce: "NO", ui_locales: "es",
    });
    const chosen = authorizationUrl(as, oidc.login, "https://visor.example.com/auth/callback", { challenge: "CH", state: "ST", nonce: "NO", silent: false, connection: "google-oauth2" });
    expect(chosen.searchParams.get("connection")).toBe("google-oauth2");
    expect(authorizationUrl(as, oidc.login, "https://visor.example.com/auth/callback", { challenge: "CH", state: "ST", nonce: "NO", silent: true }).searchParams.get("prompt")).toBe("none");
  });

  it("renews an expired session through the issuer first, then with the button", () => {
    const expired = gateOfEnd("expired", oidc);
    if (expired.kind !== "signIn") throw new Error(expired.kind);
    expect(signInStep(expired, true)).toBe("silent");
    expect(signInStep(expired, false)).toBe("prompt");
    expect(signInStep({ kind: "signIn", method: "dev", expired: true }, true)).toBe("prompt");
    expect(signInStep({ kind: "signIn", method: "oidc" }, true, true)).toBe("prompt");
  });

  it("signs out at the issuer when it publishes an end-session endpoint", () => {
    expect(logoutUrl({}, oidc.login, "IDT", "https://visor.example.com/auth/signed-out")).toBeNull();
    const url = logoutUrl({ end_session_endpoint: "https://id.example.com/oidc/logout" }, oidc.login, "IDT", "https://visor.example.com/auth/signed-out");
    expect(Object.fromEntries(url!.searchParams)).toEqual({ client_id: "visor", post_logout_redirect_uri: "https://visor.example.com/auth/signed-out", id_token_hint: "IDT" });
  });
});

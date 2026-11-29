import { describe, expect, it } from "vitest";
import { ShareError } from "../sharing/api";
import { authorizationUrl } from "./auth";
import { gateOf, gateOfEnd, shareIdOf } from "./gate";

const oidc = { devAuth: false, login: { issuer: "https://id.example.com/", clientId: "visor", audience: "https://api.example.com", scope: "openid profile email" } };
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

  it("builds an authorization code request with PKCE and the audience", () => {
    const url = authorizationUrl({ authorization_endpoint: "https://id.example.com/authorize" }, oidc.login, "https://visor.example.com/auth/callback", "CH", "ST");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "visor", redirect_uri: "https://visor.example.com/auth/callback", response_type: "code", scope: "openid profile email",
      code_challenge: "CH", code_challenge_method: "S256", state: "ST", audience: "https://api.example.com",
    });
  });
});

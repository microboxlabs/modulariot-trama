// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoginConfig } from "../sharing/contract";
import { completeLogin, hasSession, landingPath, sendEmailCode, signInWithCode, SIGN_IN_NOT_DONE, silentAllowed, takeNotice } from "./auth";

const login: LoginConfig = { issuer: "https://id.example.com/", clientId: "visor-web", scope: "openid profile email" };
const BOARD = "/Ab12Cd34Ef56Gh78Ij90Kl";

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const b64 = (v: unknown) => btoa(JSON.stringify(v)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const now = () => Math.floor(Date.now() / 1000);
const idToken = () => `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: login.issuer, aud: login.clientId, sub: "email|1", iat: now(), exp: now() + 600 })}.c2ln`;
let requests: { url: string; body: string }[];

beforeEach(() => {
  sessionStorage.clear();
  requests = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    requests.push({ url: String(url), body: String(init?.body ?? "") });
    if (String(url).endsWith("/oauth/token")) return json({ access_token: "opaque", token_type: "Bearer", expires_in: 86400, id_token: idToken() });
    return json({ issuer: login.issuer, authorization_endpoint: "https://id.example.com/authorize", token_endpoint: "https://id.example.com/oauth/token" });
  }));
});

afterEach(() => vi.unstubAllGlobals());

const returnFrom = (query: string, silent: boolean) => {
  sessionStorage.setItem("trama-viewer:pending", JSON.stringify({ verifier: "v", state: "ST", nonce: "NO", returnTo: BOARD, silent }));
  history.replaceState(null, "", `/auth/callback?${query}&state=ST`);
  return completeLogin(login);
};

describe("return from the issuer", () => {
  it("goes back to the islands console when the sign-in started there", async () => {
    sessionStorage.setItem("trama-viewer:pending", JSON.stringify({ verifier: "v", state: "ST", nonce: "NO", returnTo: "/islands", silent: true }));
    history.replaceState(null, "", "/auth/callback?error=login_required&state=ST");
    await expect(completeLogin(login)).resolves.toBe("/islands");
  });

  it("does not follow any other path", async () => {
    sessionStorage.setItem("trama-viewer:pending", JSON.stringify({ verifier: "v", state: "ST", nonce: "NO", returnTo: "https://otro.example.com/islands", silent: true }));
    history.replaceState(null, "", "/auth/callback?error=login_required&state=ST");
    await expect(completeLogin(login)).resolves.toBe("/");
  });
});

describe("return from the issuer without a session", () => {
  it("takes a cancelled sign-in back to the board with a notice and no silent retry", async () => {
    await expect(returnFrom("error=access_denied&error_description=User%20cancelled", false)).resolves.toBe(BOARD);
    expect(takeNotice()).toBe(SIGN_IN_NOT_DONE);
    expect(takeNotice()).toBeNull();
    expect(silentAllowed()).toBe(false);
  });

  it("takes a silent try that needs the person back to the board without a notice", async () => {
    await expect(returnFrom("error=login_required", true)).resolves.toBe(BOARD);
    expect(takeNotice()).toBeNull();
  });

  it("still fails a silent try the issuer refuses for another reason", async () => {
    await expect(returnFrom("error=server_error", true)).rejects.toThrow();
  });
});

describe("after signing out", () => {
  it("goes back to the board, which asks for a session again", () => {
    sessionStorage.setItem("trama-viewer:signed-out", BOARD);
    history.replaceState(null, "", "/auth/signed-out");
    expect(landingPath(location.pathname)).toBe(BOARD);
    expect(location.pathname).toBe(BOARD);
    expect(silentAllowed()).toBe(false);
  });

  it("goes back to the islands console after signing out there", () => {
    sessionStorage.setItem("trama-viewer:signed-out", "/islands");
    history.replaceState(null, "", "/auth/signed-out");
    expect(landingPath(location.pathname)).toBe("/islands");
  });

  it("stays on the signed-out page without a board to go back to", () => {
    sessionStorage.setItem("trama-viewer:signed-out", "/");
    history.replaceState(null, "", "/auth/signed-out");
    expect(landingPath(location.pathname)).toBe("/auth/signed-out");
  });
});

describe("e-mail code", () => {
  it("asks the issuer to e-mail a code", async () => {
    await sendEmailCode(login, " ana@example.com ");
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe("https://id.example.com/passwordless/start");
    expect(JSON.parse(requests[0].body)).toMatchObject({ client_id: "visor-web", connection: "email", email: "ana@example.com", send: "code", authParams: { scope: "openid profile email" } });
  });

  it("signs in with the code at the viewer's callback, without a refresh token", async () => {
    sessionStorage.setItem("trama-viewer:signed-out", BOARD);
    await signInWithCode(login, " ana@example.com ", "123456");
    const grant = new URLSearchParams(requests.find((r) => r.url.endsWith("/oauth/token"))!.body);
    expect(grant.get("grant_type")).toBe("http://auth0.com/oauth/grant-type/passwordless/otp");
    expect([grant.get("username"), grant.get("otp"), grant.get("realm")]).toEqual(["ana@example.com", "123456", "email"]);
    expect(grant.get("redirect_uri")).toBe(`${location.origin}/auth/callback`);
    expect(grant.get("scope")).toBe("openid profile email");
    expect(hasSession()).toBe(true);
    expect(silentAllowed()).toBe(true);
  });
});

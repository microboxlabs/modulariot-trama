// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoginConfig } from "../sharing/contract";
import { completeLogin, SIGN_IN_NOT_DONE, silentAllowed, takeNotice } from "./auth";

const login: LoginConfig = { issuer: "https://id.example.com/", clientId: "visor-web", scope: "openid profile email" };
const BOARD = "/Ab12Cd34Ef56Gh78Ij90Kl";

beforeEach(() => {
  sessionStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    issuer: login.issuer, authorization_endpoint: "https://id.example.com/authorize", token_endpoint: "https://id.example.com/oauth/token",
  }), { status: 200, headers: { "content-type": "application/json" } })));
});

afterEach(() => vi.unstubAllGlobals());

const returnFrom = (query: string, silent: boolean) => {
  sessionStorage.setItem("trama-viewer:pending", JSON.stringify({ verifier: "v", state: "ST", nonce: "NO", returnTo: BOARD, silent }));
  history.replaceState(null, "", `/auth/callback?${query}&state=ST`);
  return completeLogin(login);
};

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

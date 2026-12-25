// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LoginConfig } from "../sharing/contract";
import { beginLogin, sendEmailCode, signInWithCode } from "./auth";
import { viewerAuth } from "./ViewerSignIn";

vi.mock("./auth", () => ({
  beginLogin: vi.fn(() => new Promise<void>(() => {})),
  sendEmailCode: vi.fn(async () => {}),
  signInWithCode: vi.fn(async () => {}),
  takeNotice: vi.fn(() => null),
}));

const base: LoginConfig = { issuer: "https://issuer.example.com/", clientId: "visor-web", scope: "openid profile email" };
const full: LoginConfig = { ...base, connections: [{ label: "Google", connection: "google-oauth2" }], passwordless: true };
afterEach(() => vi.clearAllMocks());

describe("viewerAuth", () => {
  it("offers the providers and the e-mail code like the app", () => {
    expect(viewerAuth(full, "/b", null, vi.fn()).form).toEqual({ connections: full.connections, code: true });
    expect(viewerAuth(base, "/b", null, vi.fn()).form).toBeNull();
    expect(viewerAuth(base, "/b", "Tu sesión venció.", vi.fn()).state).toEqual({ status: "signedOut", note: "Tu sesión venció." });
  });

  it("stays locked once the redirect left, until the page is shown again", async () => {
    vi.mocked(beginLogin).mockImplementationOnce(async () => {});
    const settled = vi.fn();
    void viewerAuth(full, "/b", null, vi.fn()).federated("google-oauth2").then(settled);
    await Promise.resolve();
    await Promise.resolve();
    expect(beginLogin).toHaveBeenCalledWith(full, "/b", { connection: "google-oauth2" });
    expect(settled).not.toHaveBeenCalled();
    dispatchEvent(new Event("pageshow"));
    await vi.waitFor(() => expect(settled).toHaveBeenCalled());
  });

  it("reports a redirect that cannot start", async () => {
    const auth = viewerAuth(full, "/b", null, vi.fn());
    vi.mocked(beginLogin).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(auth.signIn()).rejects.toThrow("No se pudo conectar con el servicio de inicio de sesión");
  });

  it("sends the code and opens the session in the page", async () => {
    const onSession = vi.fn();
    const auth = viewerAuth(full, "/b", null, onSession);
    await auth.sendCode("ana@example.com");
    await auth.withCode("ana@example.com", "123456");
    expect(sendEmailCode).toHaveBeenCalledWith(full, "ana@example.com");
    expect(signInWithCode).toHaveBeenCalledWith(full, "ana@example.com", "123456");
    expect(onSession).toHaveBeenCalledOnce();
  });
});

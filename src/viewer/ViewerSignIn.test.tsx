// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoginConfig } from "../sharing/contract";
import { beginLogin, sendEmailCode, signInWithCode } from "./auth";
import { viewerAuth, ViewerSignIn } from "./ViewerSignIn";

vi.mock("./auth", () => ({
  beginLogin: vi.fn(() => new Promise<void>(() => {})),
  sendEmailCode: vi.fn(async () => {}),
  signInWithCode: vi.fn(async () => {}),
  takeNotice: vi.fn(() => null),
}));

const base: LoginConfig = { issuer: "https://issuer.example.com/", clientId: "visor-web", scope: "openid profile email" };
const full: LoginConfig = { ...base, connections: [{ label: "Google", connection: "google-oauth2" }], passwordless: true };
const handlers = () => ({ onError: vi.fn(), onSession: vi.fn() });

afterEach(() => vi.clearAllMocks());

describe("viewerAuth", () => {
  it("offers the providers and the e-mail code like the app", () => {
    expect(viewerAuth(full, "/b", null, handlers()).form).toEqual({ connections: full.connections, code: true });
    expect(viewerAuth(base, "/b", null, handlers()).form).toBeNull();
    expect(viewerAuth(base, "/b", "Tu sesión venció.", handlers()).state).toEqual({ status: "signedOut", note: "Tu sesión venció." });
  });

  it("starts one redirect at a time and allows another after a failure", async () => {
    const h = handlers();
    let reject = (_: Error) => {};
    vi.mocked(beginLogin).mockImplementationOnce(() => new Promise<void>((_, no) => (reject = no)));
    const auth = viewerAuth(full, "/b", null, h);
    const first = auth.federated("google-oauth2");
    void auth.federated("email");
    expect(beginLogin).toHaveBeenCalledTimes(1);
    expect(beginLogin).toHaveBeenCalledWith(full, "/b", { connection: "google-oauth2" });
    reject(new Error("sin red"));
    await first;
    expect(h.onError).toHaveBeenCalled();
    void auth.signIn();
    expect(beginLogin).toHaveBeenLastCalledWith(full, "/b", { connection: undefined });
  });

  it("sends the code and opens the session in the page", async () => {
    const h = handlers();
    const auth = viewerAuth(full, "/b", null, h);
    await auth.sendCode("ana@example.com");
    await auth.withCode("ana@example.com", "123456");
    expect(sendEmailCode).toHaveBeenCalledWith(full, "ana@example.com");
    expect(signInWithCode).toHaveBeenCalledWith(full, "ana@example.com", "123456");
    expect(h.onSession).toHaveBeenCalledOnce();
  });
});

describe("ViewerSignIn", () => {
  let host: HTMLElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("is the app's sign-in screen", () => {
    act(() => root.render(<ViewerSignIn login={full} path="/b" {...handlers()} />));
    expect(host.querySelector("h1")?.textContent).toBe("Accede a Trama");
    expect([...host.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Continuar con Google", "Continuar"]);
    expect(host.querySelector("input[type=email]")).not.toBeNull();
    expect(host.querySelector(".access-legal")).not.toBeNull();
  });
});

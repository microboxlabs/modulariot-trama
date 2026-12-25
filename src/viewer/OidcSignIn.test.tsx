// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoginConfig } from "../sharing/contract";
import { OidcSignIn } from "./ViewerApp";

const base: LoginConfig = { issuer: "https://issuer.example.com/", clientId: "visor-web", scope: "openid profile email" };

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

const render = (login: LoginConfig, begin = vi.fn(() => new Promise<void>(() => {}))) => {
  act(() => root.render(<OidcSignIn login={login} begin={begin} />));
  return begin;
};
const buttons = () => [...host.querySelectorAll("button")].map((b) => b.textContent);
const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === text)!;
const click = (text: string) => act(() => button(text).click());

describe("OidcSignIn", () => {
  it("offers each provider and the e-mail code, like the app", () => {
    const begin = render({ ...base, connections: [{ label: "Google", connection: "google-oauth2" }], passwordless: true });
    expect(buttons()).toEqual(["Continuar con Google", "Continuar con correo"]);
    click("Continuar con Google");
    expect(begin.mock.calls).toEqual([["google-oauth2"]]);
    expect(host.querySelector(".access-legal")?.textContent).toBe("Al continuar aceptas los Términos y la Política de privacidad.");
  });

  it("starts one sign-in at a time and allows another after a failure", async () => {
    let reject = (_: Error) => {};
    const begin = render({ ...base, connections: [{ label: "Google", connection: "google-oauth2" }], passwordless: true },
      vi.fn(() => new Promise<void>((_, no) => (reject = no))));
    click("Continuar con Google");
    expect(button("Continuar con correo").disabled).toBe(true);
    click("Continuar con correo");
    expect(begin).toHaveBeenCalledTimes(1);
    await act(async () => reject(new Error("sin red")));
    click("Continuar con correo");
    expect(begin.mock.calls).toEqual([["google-oauth2"], ["email"]]);
  });

  it("shows the notice of a sign-in that came back without a session", () => {
    sessionStorage.setItem("trama-viewer:notice", "No se completó el inicio de sesión. Intenta de nuevo o elige otra opción.");
    render({ ...base, passwordless: true });
    expect(host.querySelector(".signin-notice")?.textContent).toBe("No se completó el inicio de sesión. Intenta de nuevo o elige otra opción.");
    expect(sessionStorage.getItem("trama-viewer:notice")).toBeNull();
  });

  it("offers only the e-mail code when no provider is set", () => {
    const begin = render({ ...base, passwordless: true });
    expect(buttons()).toEqual(["Continuar con correo"]);
    click("Continuar con correo");
    expect(begin).toHaveBeenCalledWith("email");
  });

  it("sends people to the issuer's page without providers or e-mail code", () => {
    const begin = render(base);
    expect(buttons()).toEqual(["Iniciar sesión"]);
    click("Iniciar sesión");
    expect(begin).toHaveBeenCalledWith(undefined);
    expect(host.querySelector(".access-legal")).not.toBeNull();
  });
});

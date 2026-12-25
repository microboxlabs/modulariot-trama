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

const render = (login: LoginConfig, begin = vi.fn()) => {
  act(() => root.render(<OidcSignIn login={login} begin={begin} />));
  return begin;
};
const buttons = () => [...host.querySelectorAll("button")].map((b) => b.textContent);
const click = (text: string) => act(() => [...host.querySelectorAll("button")].find((b) => b.textContent === text)!.click());

describe("OidcSignIn", () => {
  it("offers each provider and the e-mail code, like the app", () => {
    const begin = render({ ...base, connections: [{ label: "Google", connection: "google-oauth2" }], passwordless: true });
    expect(buttons()).toEqual(["Continuar con Google", "Continuar con correo"]);
    click("Continuar con Google");
    click("Continuar con correo");
    expect(begin.mock.calls).toEqual([["google-oauth2"], ["email"]]);
    expect(host.querySelector(".access-legal")?.textContent).toBe("Al continuar aceptas los Términos y la Política de privacidad.");
  });

  it("offers only the e-mail code when no provider is set", () => {
    render({ ...base, passwordless: true });
    expect(buttons()).toEqual(["Continuar con correo"]);
  });

  it("sends people to the issuer's page without providers or e-mail code", () => {
    const begin = render(base);
    expect(buttons()).toEqual(["Iniciar sesión"]);
    click("Iniciar sesión");
    expect(begin).toHaveBeenCalledWith();
    expect(host.querySelector(".access-legal")).not.toBeNull();
  });
});

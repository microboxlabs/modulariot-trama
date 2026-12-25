// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FormConfig } from "../auth/auth0";
import { SignInScreen, type AccessAuth } from "./SignInScreen";

const EMAIL = "ana@example.com";
const form: FormConfig = { connections: [{ label: "Google", connection: "google-oauth2" }], code: true };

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

function mount(federated: AccessAuth["federated"] = async () => {}) {
  const sendCode = vi.fn(async () => {});
  const withCode = vi.fn(async () => {});
  const noop = async () => {};
  const auth = { state: { status: "signedOut" }, form, federated, sendCode, withCode, signIn: noop, cancel: () => {}, confirmEmail: noop, signOut: noop } as AccessAuth;
  act(() => root.render(<SignInScreen auth={auth} />));
  return { sendCode, withCode };
}

const emailInput = () => host.querySelector<HTMLInputElement>('input[type="email"]');
const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === text)!;

function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function sendTo(email: string) {
  act(() => type(emailInput()!, email));
  await act(async () => button("Continuar").click());
}

describe("sign-in with a code by e-mail", () => {
  it("sends the code with Continuar and shows the address as text", async () => {
    const { sendCode } = mount();
    await sendTo(` ${EMAIL} `);
    expect(sendCode).toHaveBeenCalledWith(EMAIL);
    expect(host.querySelector("h1")?.textContent).toBe("Revisa tu correo");
    expect(emailInput()).toBeNull();
    expect(host.querySelector(".signin-sent")?.textContent).toBe(`Te enviamos un código a ${EMAIL}.`);
    expect(host.querySelector(".signin-sent strong")?.textContent).toBe(EMAIL);
    expect(host.querySelectorAll(".code-slot")).toHaveLength(6);
    expect(host.textContent).toContain("Al continuar aceptas los");
  });

  it("does not send to an invalid address", async () => {
    const { sendCode } = mount();
    await sendTo("ana@");
    expect(sendCode).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Escribe un correo válido.");
  });

  it("sends another code to the same address", async () => {
    const { sendCode } = mount();
    await sendTo(EMAIL);
    await act(async () => button("Enviar otro código").click());
    expect(sendCode).toHaveBeenNthCalledWith(2, EMAIL);
    expect(host.querySelector("h1")?.textContent).toBe("Revisa tu correo");
  });

  it("goes back to an editable field with Usar otro correo", async () => {
    mount();
    await sendTo(EMAIL);
    act(() => button("Usar otro correo").click());
    expect(host.querySelector("h1")?.textContent).toBe("Accede a Trama");
    expect(emailInput()?.value).toBe(EMAIL);
    expect(emailInput()?.disabled).toBe(false);
  });

  it("signs in with the sixth digit", async () => {
    const { withCode } = mount();
    await sendTo(EMAIL);
    const input = host.querySelector<HTMLInputElement>('input[name="code"]')!;
    await act(async () => type(input, "123456"));
    expect(withCode).toHaveBeenCalledWith(EMAIL, "123456");
  });
});

describe("sign-in with a provider", () => {
  it("locks the screen until the provider's sign-in settles and shows its failure", async () => {
    let fail = (_: Error) => {};
    mount(() => new Promise<void>((_, no) => (fail = no)));
    act(() => button("Continuar con Google").click());
    expect(button("Continuar con Google").disabled).toBe(true);
    expect(emailInput()!.disabled).toBe(true);
    await act(async () => fail(new Error("No se pudo conectar.")));
    expect(button("Continuar con Google").disabled).toBe(false);
    expect(host.querySelector(".signin-error")?.textContent).toBe("No se pudo conectar.");
  });
});

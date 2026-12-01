import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { FormConfig } from "../auth/auth0";
import type { AuthState } from "../auth/useAuth";
import { gateOf } from "./access";
import { SignInScreen, type AccessAuth } from "./SignInScreen";

const noop = async () => {};
const auth = (form: FormConfig | null, state: AuthState = { status: "signedOut" }) =>
  ({ state, form, federated: noop, withPassword: noop, resetPassword: noop, sendCode: noop, withCode: noop, signIn: noop, cancel: () => {}, confirmEmail: noop, signOut: noop }) as AccessAuth;
const full: FormConfig = { connections: [{ label: "Google", connection: "google-oauth2" }], realm: "Username-Password", code: false };

describe("gate", () => {
  it("shows the splash only to a device that never had a session", () => {
    expect(gateOf("signedOut", true, false, false)).toBe("splash");
    expect(gateOf("signedOut", true, true, false)).toBe("signIn");
    expect(gateOf("signedOut", true, false, true)).toBe("signIn");
    expect(gateOf("pending", true, false, true)).toBe("signIn");
  });

  it("opens the app only with a session, or in a build without sign-in", () => {
    expect(gateOf("signedIn", true, true, false)).toBe("app");
    expect(gateOf("loading", true, true, false)).toBe("loading");
    expect(gateOf("verifyEmail", true, true, false)).toBe("verifyEmail");
    expect(gateOf("signedOut", false, false, false)).toBe("app");
  });
});

describe("access screen", () => {
  it("is one screen with providers, e-mail and password and a single Continuar", () => {
    const html = renderToStaticMarkup(<SignInScreen auth={auth(full)} />);
    expect(html).toContain("Accede a Trama");
    expect(html).toContain("Continuar con Google");
    expect(html.match(/type="submit"[^>]*>Continuar</g)).toHaveLength(1);
    expect(html).toContain("Olvidé mi contraseña");
    expect(html).not.toMatch(/Crear cuenta|Iniciar sesión|Ya tengo cuenta/);
    expect(html).not.toContain("código por correo");
    expect(renderToStaticMarkup(<SignInScreen auth={auth({ ...full, code: true })} />)).toContain("Entrar con un código por correo");
  });

  it("links the terms and the privacy policy", () => {
    for (const form of [full, null]) {
      const html = renderToStaticMarkup(<SignInScreen auth={auth(form)} />);
      expect(html).toContain("Al continuar aceptas los");
      expect(html).toContain('href="https://modulariot.com/terms"');
      expect(html).toContain('href="https://modulariot.com/privacy"');
    }
  });

  it("cannot be closed without a session", () => {
    for (const form of [full, null]) {
      const html = renderToStaticMarkup(<SignInScreen auth={auth(form)} />);
      expect(html).not.toContain('aria-label="Cerrar"');
      expect(html).not.toContain('role="dialog"');
      expect(html).not.toMatch(/>(Cerrar|Cancelar)</);
    }
  });

  it("shows why the last session ended and the browser wait", () => {
    expect(renderToStaticMarkup(<SignInScreen auth={auth(full, { status: "signedOut", note: "Tu sesión venció." })} />)).toContain("Tu sesión venció.");
    expect(renderToStaticMarkup(<SignInScreen auth={auth(full, { status: "pending" })} />)).toContain("Continúa en el navegador");
  });
});

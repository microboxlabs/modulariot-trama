import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { FormConfig } from "../auth/auth0";
import type { AuthState } from "../auth/useAuth";
import type { Auth } from "../auth/useAuth";
import { parsePlan } from "../platform/plan";
import { gateOf, planMissing } from "./access";
import { Account } from "./Account";
import { SignInScreen, type AccessAuth } from "./SignInScreen";

const noop = async () => {};
const auth = (form: FormConfig | null, state: AuthState = { status: "signedOut" }) =>
  ({ state, form, federated: noop, sendCode: noop, withCode: noop, signIn: noop, cancel: () => {}, confirmEmail: noop, signOut: noop }) as AccessAuth;
const full: FormConfig = { connections: [{ label: "Google", connection: "google-oauth2" }], code: true };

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

  it("asks for a plan only to a signed-in person whose organisation has none now", () => {
    expect(gateOf("signedIn", true, true, false, true)).toBe("choosePlan");
    expect(gateOf("signedOut", true, true, false, true)).toBe("signIn");
    expect(gateOf("signedIn", false, true, false, true)).toBe("app");
  });

  it("needs a plan read now that gives no access; a kept or missing plan never blocks", () => {
    const now = new Date("2026-12-15T00:00:00Z");
    const plan = (status: string, validUntil: string | null = null) => parsePlan({ status, offer: { code: "PRO", name: "Pro" }, limits: {}, features: {}, validUntil })!;
    expect(planMissing({ plan: plan("NONE"), stale: false }, now)).toBe(true);
    expect(planMissing({ plan: plan("NONE"), stale: true }, now)).toBe(false);
    expect(planMissing({ plan: null, stale: true }, now)).toBe(false);
    expect(planMissing({ plan: plan("ACTIVE"), stale: false }, now)).toBe(false);
    expect(planMissing({ plan: plan("TRIAL", "2026-12-20T00:00:00Z"), stale: false }, now)).toBe(false);
    expect(planMissing({ plan: plan("CANCELED", "2026-12-20T00:00:00Z"), stale: false }, now)).toBe(false);
    expect(planMissing({ plan: plan("CANCELED", "2026-12-10T00:00:00Z"), stale: false }, now)).toBe(true);
    expect(planMissing({ plan: plan("PAST_DUE", "2026-12-10T00:00:00Z"), stale: false }, now)).toBe(true);
  });
});

describe("account foot", () => {
  const foot = (state: AuthState) =>
    renderToStaticMarkup(<Account auth={{ state, configured: true, signIn: noop, cancel: () => {}, signOut: noop } as unknown as Auth} organizations={{ list: [], active: "norte" }}
      onRefreshOrganizations={() => {}} onSwitchOrganization={() => {}} compact={false} aiLabel={null} aiApp={null} onSettings={() => {}} onShortcuts={() => {}} onReleaseNotes={() => {}} />);

  it("opens the app offline with the last identity and says Sin conexión next to the organisation", () => {
    expect(gateOf("signedIn", true, true, false)).toBe("app");
    const html = foot({ status: "signedIn", identity: { name: "Ana" }, offline: true });
    expect(html).toContain("Ana");
    expect(html).toContain("norte · Sin conexión");
    expect(foot({ status: "signedIn", identity: { name: "Ana" } })).not.toContain("Sin conexión");
  });

  it("shows the not-accepted note while signed in", () => {
    const note = "No pudimos conectar tu cuenta con ModularIoT. Intenta de nuevo en unos minutos.";
    expect(foot({ status: "signedIn", identity: { name: "Ana" }, note })).toContain(note);
  });
});

describe("access screen", () => {
  it("is one screen with providers, the e-mail field and a single Continuar", () => {
    const html = renderToStaticMarkup(<SignInScreen auth={auth(full)} />);
    expect(html).toContain("Accede a Trama");
    expect(html).toContain("Continuar con Google");
    expect(html).toContain('type="email"');
    expect(html).toContain("signin-or");
    expect(html.match(/type="submit"[^>]*>Continuar</g)).toHaveLength(1);
    expect(html).not.toMatch(/contraseña|código por correo/i);
  });

  it("shows only the providers without the e-mail code", () => {
    const html = renderToStaticMarkup(<SignInScreen auth={auth({ ...full, code: false })} />);
    expect(html).toContain("Continuar con Google");
    expect(html).not.toContain('type="email"');
    expect(html).not.toContain("signin-or");
    expect(html).not.toContain('type="submit"');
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

// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { accountPath, startAccount, wantedOf, type AccountDeps } from "./account";
import type { Return, SiteAuth } from "./auth";
import html from "./account.html?raw";
import catalog from "./offers.json";

const API = "https://api.example.com";
const SITE = "https://trama.example.com";
const NOW = new Date(2026, 11, 5, 12);
const PLAN = "/api/v1/orgs/norte/products/trama";
const OWNER = { organizationId: "1", slug: "norte", displayName: "Planta Norte", role: "OWNER" };
const MEMBER = { organizationId: "2", slug: "sur", displayName: "Bodega Sur", role: "MEMBER" };
const ACTIVE = { product: "trama", status: "ACTIVE", offer: { code: "PRO", name: "Pro" }, validUntil: "2027-01-05T12:00:00Z", source: "SUBSCRIPTION", introPrice: null, introUntil: null };
const NONE = { product: "trama", status: "NONE", offer: null };
const SUBSCRIPTION = { status: "ACTIVE", offer: { code: "PRO", name: "Pro" }, period: "MONTHLY", amount: 19990, listAmount: 19990, validUntil: "2027-01-05T12:00:00Z" };

type Answer = { status: number; body?: unknown };

function fakeAuth(over: Partial<{ signedIn: boolean; callback: Return | null | "refused" }> = {}) {
  const { signedIn = true, callback = null } = over;
  const auth = {
    callback: vi.fn(async () => {
      if (callback === "refused") throw new Error("access_denied");
      return callback;
    }),
    signedIn: vi.fn(async () => signedIn),
    token: vi.fn(async (fresh: boolean) => (fresh ? "fresh-token" : "token")),
    email: vi.fn(async () => "persona@example.com"),
    signIn: vi.fn(async () => {}),
    signOut: vi.fn(async () => {}),
  };
  return auth satisfies SiteAuth;
}

function harness(answers: Record<string, Answer | Answer[]>, opts: { auth?: SiteAuth | null; url?: string } = {}) {
  const calls: { key: string; init?: RequestInit }[] = [];
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${String(input).replace(API, "")}`;
    calls.push({ key, init });
    const entry = answers[key];
    const answer = Array.isArray(entry) ? (entry.length > 1 ? entry.shift() : entry[0]) : entry;
    if (!answer) return new Response(JSON.stringify({ error: "x", code: "not_found" }), { status: 404 });
    return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), { status: answer.status });
  });
  const go = vi.fn();
  const replace = vi.fn();
  const deps: AccountDeps = {
    api: API,
    auth: opts.auth === undefined ? fakeAuth() : opts.auth,
    fetch: fetchFn as unknown as typeof fetch,
    url: opts.url ?? `${SITE}/account.html`,
    go,
    replace,
    now: () => NOW,
  };
  return { deps, calls, go, replace, sent: (key: string) => JSON.parse(String(calls.find((c) => c.key === key)?.init?.body)) };
}

const owner = (plan: { status: string; [k: string]: unknown } = ACTIVE, extra: Record<string, Answer | Answer[]> = {}) => ({
  "GET /api/v1/me/scopes": { status: 200, body: [OWNER] },
  [`GET ${PLAN}/plan`]: { status: 200, body: plan },
  [`GET ${PLAN}/subscription`]: plan.status === "NONE" ? { status: 404, body: { error: "x", code: "subscription_not_found" } } : { status: 200, body: SUBSCRIPTION },
  "GET /api/v1/products/trama/offers": { status: 200, body: catalog },
  ...extra,
});

const state = () => document.querySelector<HTMLElement>("[data-account]")?.dataset.state;
const textOf = (sel: string) => document.querySelector(sel)?.textContent?.replaceAll(/\s+/g, " ").trim() ?? "";
const shown = (sel: string) => {
  const el = document.querySelector<HTMLElement>(sel);
  return !!el && !el.closest("[hidden]");
};
const click = (sel: string) => document.querySelector<HTMLElement>(sel)!.click();
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  document.documentElement.innerHTML = html.replace(/^<!doctype html>/i, "").replaceAll(/<link rel="stylesheet"[^>]*>/g, "");
});

describe("account page addresses", () => {
  it("reads only plain org, offer and period values", () => {
    expect(wantedOf(`${SITE}/account.html?org=norte&offer=pro&period=annual`)).toEqual({ org: "norte", offer: "PRO", period: "ANNUAL" });
    expect(wantedOf(`${SITE}/account.html?org=<x>&offer=a%20b&period=weekly`)).toEqual({});
    expect(accountPath({ org: "norte", offer: "PRO", period: "MONTHLY" })).toBe("/account.html?org=norte&offer=PRO&period=MONTHLY");
    expect(accountPath({})).toBe("/account.html");
  });
});

describe("account page", () => {
  it("says sign-in is not available without a configured client", async () => {
    const h = harness({}, { auth: null });
    await startAccount(document, h.deps);
    expect(state()).toBe("unavailable");
    expect(textOf("[data-panel=unavailable]")).toContain("El inicio de sesión no está disponible.");
    expect(h.calls).toHaveLength(0);
  });

  it("asks a signed-out person to sign in and keeps the chosen plan for after", async () => {
    const auth = fakeAuth({ signedIn: false });
    const h = harness({}, { auth, url: `${SITE}/account.html?offer=PRO&period=ANNUAL` });
    await startAccount(document, h.deps);
    expect(state()).toBe("signedOut");
    expect(shown("[data-sign-in-error]")).toBe(false);
    click("[data-sign-in]");
    expect(auth.signIn).toHaveBeenCalledWith({ offer: "PRO", period: "ANNUAL" });
    expect(h.calls).toHaveLength(0);
  });

  it("goes straight to the sign-in when opened from the app signed out", async () => {
    const auth = fakeAuth({ signedIn: false });
    const h = harness({}, { auth, url: `${SITE}/account.html?org=sur` });
    await startAccount(document, h.deps);
    expect(auth.signIn).toHaveBeenCalledWith({ org: "sur" });
    expect(h.calls).toHaveLength(0);
  });

  it("finishes the sign-in and restores the organization and plan from before it", async () => {
    const auth = fakeAuth({ callback: { org: "norte", offer: "TEAM", period: "ANNUAL" } });
    const h = harness(owner(), { auth, url: `${SITE}/account.html?code=abc&state=xyz` });
    await startAccount(document, h.deps);
    expect(auth.callback).toHaveBeenCalledWith(`${SITE}/account.html?code=abc&state=xyz`);
    expect(h.replace).toHaveBeenCalledWith("/account.html?org=norte&offer=TEAM&period=ANNUAL");
    expect(state()).toBe("account");
    expect(document.querySelector("[data-offer=TEAM]")?.hasAttribute("data-selected")).toBe(true);
    expect(document.querySelector("[data-period=ANNUAL]")?.getAttribute("aria-pressed")).toBe("true");
  });

  it("shows a refused sign-in as signed out with a message", async () => {
    const h = harness({}, { auth: fakeAuth({ callback: "refused" }), url: `${SITE}/account.html?error=access_denied&state=xyz` });
    await startAccount(document, h.deps);
    expect(state()).toBe("signedOut");
    expect(textOf("[data-sign-in-error]")).toBe("No se pudo completar el inicio de sesión. Inténtalo de nuevo.");
    expect(h.replace).toHaveBeenCalledWith("/account.html");
  });

  it("shows the active plan of the only organization with its next charge and owner actions", async () => {
    const h = harness(owner());
    await startAccount(document, h.deps);
    expect(state()).toBe("account");
    expect(shown("[data-org-picker]")).toBe(false);
    expect(textOf("[data-org-name]")).toBe("Planta Norte");
    expect(textOf("[data-user-email]")).toBe("persona@example.com");
    expect(textOf("[data-plan-name]")).toBe("Pro");
    expect(textOf("[data-plan-status]")).toBe("Activo");
    expect(textOf("[data-current]")).toContain("Próximo cobro: $19.990");
    expect(shown("[data-change-plan]")).toBe(true);
    expect(shown("[data-cancel]")).toBe(true);
    expect(document.querySelector("[data-choose]")).toBeNull();
    const auth = h.calls.find((c) => c.key === "GET /api/v1/me/scopes")!.init!.headers as Record<string, string>;
    expect(auth.authorization).toBe("Bearer token");
    const offers = h.calls.find((c) => c.key === "GET /api/v1/products/trama/offers")!.init!.headers as Record<string, string>;
    expect(offers.authorization).toBeUndefined();
  });

  it("shows an intro price as the first charge, then the list price, without calling it a promotion", async () => {
    const h = harness(owner({ ...ACTIVE, introPrice: 12340, introUntil: "2027-01-05T12:00:00Z" }));
    await startAccount(document, h.deps);
    expect(textOf("[data-current]")).toContain("Primer cobro: $12.340. Desde el 5 de enero de 2027: $19.990 /mes");
    expect(textOf("[data-current]")).not.toMatch(/lanzamiento|promoci/i);
  });

  it("opens the plan list from Cambiar plan and marks the current plan", async () => {
    const h = harness(owner());
    await startAccount(document, h.deps);
    click("[data-change-plan]");
    expect(shown("[data-choose]")).toBe(true);
    expect(textOf("[data-offer=PRO] .offer-action")).toBe("Tu plan");
    expect(document.querySelectorAll("[data-change-to]")).toHaveLength(2);
    expect(textOf(".enterprise-row")).toContain("Hablemos");
  });

  it("lets a person with several organizations pick one, marking the ones they own", async () => {
    const h = harness({
      ...owner(),
      "GET /api/v1/me/scopes": { status: 200, body: [OWNER, MEMBER] },
      "GET /api/v1/orgs/sur/products/trama/plan": { status: 200, body: NONE },
    }, { url: `${SITE}/account.html?org=sur` });
    await startAccount(document, h.deps);
    const select = document.querySelector<HTMLSelectElement>("[data-org-select]")!;
    expect(shown("[data-org-picker]")).toBe(true);
    expect([...select.options].map((o) => o.textContent)).toEqual(["Bodega Sur", "Planta Norte (tuya)"]);
    expect(select.value).toBe("sur");
    expect(textOf("[data-member-note]")).toBe("Solo el dueño de la organización puede contratar o cambiar el plan. Pídeselo a quien la administra.");
    expect(document.querySelector("[data-choose]")).toBeNull();
    expect(h.calls.some((c) => c.key.startsWith("GET /api/v1/orgs/sur/products/trama/subscription"))).toBe(false);

    select.value = "norte";
    select.dispatchEvent(new Event("change"));
    await settle();
    await settle();
    expect(h.replace).toHaveBeenLastCalledWith("/account.html?org=norte");
    expect(textOf("[data-plan-name]")).toBe("Pro");
    expect(shown("[data-change-plan]")).toBe(true);
  });

  it("opens the plan list at once when the organization has no plan", async () => {
    const h = harness(owner(NONE, { [`GET ${PLAN}/subscription`]: { status: 404, body: { error: "x", code: "subscription_not_found" } } }));
    await startAccount(document, h.deps);
    expect(textOf("[data-plan-name]")).toBe("Sin plan");
    expect(textOf("[data-plan-status]")).toBe("Sin plan");
    expect(shown("[data-choose]")).toBe(true);
    expect(textOf("#choose-title")).toBe("Elige un plan");
    expect(shown("[data-cancel]")).toBe(false);
    expect(document.querySelector("[data-offer=PRO]")?.querySelector("[data-contract]")?.className).toBe("btn-primary");
  });

  it("shows the days left of a trial", async () => {
    const h = harness(owner({ ...ACTIVE, status: "TRIAL", source: "TRIAL", trialEndsAt: "2026-12-15T12:00:00", validUntil: "2026-12-15T12:00:00" }, { [`GET ${PLAN}/subscription`]: { status: 404 } }));
    await startAccount(document, h.deps);
    expect(textOf("[data-plan-status]")).toBe("Prueba");
    expect(textOf("[data-current]")).toContain("Prueba hasta el 15 de diciembre, quedan 10 días");
    expect(shown("[data-choose]")).toBe(true);
  });

  it("explains a payment past due and keeps cancelling available", async () => {
    const h = harness(owner({ ...ACTIVE, status: "PAST_DUE", validUntil: "2026-12-20T12:00:00" }, { [`GET ${PLAN}/subscription`]: { status: 200, body: { ...SUBSCRIPTION, status: "PAST_DUE" } } }));
    await startAccount(document, h.deps);
    expect(textOf("[data-plan-status]")).toBe("Pago pendiente");
    expect(textOf("[data-current]")).toContain("Pago pendiente. Mantienes el acceso hasta el 20 de diciembre.");
    expect(shown("[data-cancel]")).toBe(true);
  });

  it("contracts a plan: creates the checkout session and continues on the payment page", async () => {
    const h = harness(owner(NONE, { [`POST ${PLAN}/checkout-sessions`]: { status: 201, body: { id: "cs_4f9a8b7c6d", expiresAt: "2026-12-05T12:15:00Z" } } }));
    await startAccount(document, h.deps);
    click("[data-period=ANNUAL]");
    expect(h.replace).toHaveBeenLastCalledWith("/account.html?period=ANNUAL");
    click("[data-contract=TEAM]");
    await settle();
    expect(h.sent(`POST ${PLAN}/checkout-sessions`)).toEqual({ offer: "TEAM", period: "ANNUAL" });
    expect(h.go).toHaveBeenCalledWith("/payment.html#s=cs_4f9a8b7c6d");
  });

  it("applies a promo code to the monthly price and sends it with the checkout session", async () => {
    const h = harness(owner(NONE, {
      [`POST ${PLAN}/promo-codes/check`]: { status: 200, body: { code: "BETA", offers: ["PRO"], introPrice: 450, introMonths: 3 } },
      [`POST ${PLAN}/checkout-sessions`]: { status: 201, body: { id: "cs_4f9a8b7c6d" } },
    }));
    await startAccount(document, h.deps);
    document.querySelector<HTMLInputElement>("[data-promo-form] input")!.value = " BETA ";
    document.querySelector<HTMLFormElement>("[data-promo-form]")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await settle();
    expect(h.sent(`POST ${PLAN}/promo-codes/check`)).toEqual({ code: "BETA" });
    expect(textOf("[data-promo-on]")).toContain("BETA aplicado.");
    expect(textOf("[data-offer=PRO] .offer-price")).toBe("$450 /mes $19.990Por 3 meses, luego $19.990 /mes");
    click("[data-contract=PRO]");
    await settle();
    expect(h.sent(`POST ${PLAN}/checkout-sessions`)).toEqual({ offer: "PRO", period: "MONTHLY", promoCode: "BETA" });
  });

  it("shows a refused promo code in Spanish", async () => {
    const h = harness(owner(NONE, { [`POST ${PLAN}/promo-codes/check`]: { status: 422, body: { error: "invalid", code: "promo_code_invalid" } } }));
    await startAccount(document, h.deps);
    document.querySelector<HTMLInputElement>("[data-promo-form] input")!.value = "VIEJO";
    document.querySelector<HTMLFormElement>("[data-promo-form]")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await settle();
    expect(textOf("[data-promo-error]")).toBe("Ese código no es válido o ya venció.");
  });

  it("shows a refused contract with the app's message and stays on the page", async () => {
    const h = harness(owner(NONE, { [`POST ${PLAN}/checkout-sessions`]: { status: 409, body: { error: "x", code: "subscription_exists" } } }));
    await startAccount(document, h.deps);
    click("[data-contract=PRO]");
    await settle();
    expect(h.go).not.toHaveBeenCalled();
    expect(textOf("[data-alert] .alert-body")).toBe("Tu organización ya tiene una suscripción. Cancélala antes de contratar otro plan.");
  });

  it("cancels the subscription after a confirmation and rereads the plan", async () => {
    const h = harness(owner(ACTIVE, {
      [`GET ${PLAN}/plan`]: [{ status: 200, body: ACTIVE }, { status: 200, body: { ...ACTIVE, status: "CANCELED" } }],
      [`POST ${PLAN}/subscription/cancel`]: { status: 200, body: { ...SUBSCRIPTION, status: "CANCELED" } },
    }));
    await startAccount(document, h.deps);
    click("[data-cancel]");
    expect(textOf("[data-confirm]")).toContain("Mantienes el acceso hasta el 5 de enero de 2027.");
    click("[data-confirm-cancel]");
    await settle();
    await settle();
    expect(h.calls.some((c) => c.key === `POST ${PLAN}/subscription/cancel`)).toBe(true);
    expect(textOf("[data-plan-status]")).toBe("Cancelado");
    expect(shown("[data-cancel]")).toBe(false);
  });

  it("creates the first organization and continues to its plan", async () => {
    const h = harness({
      "GET /api/v1/me/scopes": [{ status: 200, body: [] }, { status: 200, body: [OWNER] }],
      "POST /api/v1/me/organizations": { status: 201, body: OWNER },
      [`GET ${PLAN}/plan`]: { status: 200, body: NONE },
      "GET /api/v1/products/trama/offers": { status: 200, body: catalog },
    });
    await startAccount(document, h.deps);
    expect(state()).toBe("create");
    const name = document.querySelector<HTMLInputElement>("[data-create-name]")!;
    name.value = "Planta Norte";
    name.dispatchEvent(new Event("input"));
    expect(document.querySelector<HTMLInputElement>("[data-create-slug]")!.value).toBe("planta-norte");
    document.querySelector<HTMLFormElement>("[data-create-form]")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await settle();
    await settle();
    await settle();
    expect(h.sent("POST /api/v1/me/organizations")).toEqual({ slug: "planta-norte", name: "Planta Norte" });
    expect(state()).toBe("account");
    expect(shown("[data-choose]")).toBe(true);
  });

  it("offers a retry when the organizations cannot be read", async () => {
    const h = harness({ ...owner(), "GET /api/v1/me/scopes": [{ status: 500 }, { status: 200, body: [OWNER] }] });
    await startAccount(document, h.deps);
    expect(state()).toBe("error");
    expect(textOf("[data-error-text]")).toBe("Revisa tu conexión y vuelve a intentarlo.");
    click("[data-retry]");
    await settle();
    await settle();
    expect(state()).toBe("account");
  });

  it("renews the token once when the platform answers 401", async () => {
    const auth = fakeAuth();
    const h = harness({ ...owner(), "GET /api/v1/me/scopes": [{ status: 401 }, { status: 200, body: [OWNER] }] }, { auth });
    await startAccount(document, h.deps);
    expect(auth.token).toHaveBeenCalledWith(true);
    const second = h.calls.filter((c) => c.key === "GET /api/v1/me/scopes")[1].init!.headers as Record<string, string>;
    expect(second.authorization).toBe("Bearer fresh-token");
    expect(state()).toBe("account");
  });

  it("signs out from the top bar", async () => {
    const auth = fakeAuth();
    const h = harness(owner(), { auth });
    await startAccount(document, h.deps);
    click("[data-sign-out]");
    expect(auth.signOut).toHaveBeenCalled();
  });
});

describe("changing plan", () => {
  const SCHEDULED = { offer: { code: "STARTER", name: "Starter" }, amount: 9990, effectiveAt: "2027-01-05T12:00:00Z" };
  const SESSION_OK = { status: 201, body: { id: "cs_4f9a8b7c6d", expiresAt: "2026-12-05T12:15:00Z" } };
  const subscribed = (subscription: Record<string, unknown>, extra: Record<string, Answer | Answer[]> = {}) => owner(ACTIVE, { [`GET ${PLAN}/subscription`]: { status: 200, body: { ...SUBSCRIPTION, ...subscription } }, ...extra });
  const action = (code: string) => textOf(`[data-offer=${code}] .offer-action`);
  const openList = async (h: ReturnType<typeof harness>) => {
    await startAccount(document, h.deps);
    click("[data-change-plan]");
  };

  it("offers going up or down by price on a monthly subscription, without the promotion code", async () => {
    const h = harness(owner());
    await openList(h);
    expect(action("PRO")).toBe("Tu plan");
    expect(action("STARTER")).toBe("Bajar a Starter");
    expect(action("TEAM")).toBe("Subir a Equipo");
    expect(document.querySelector("[data-promo-box]")).toBeNull();
    expect(document.querySelector("[data-period=MONTHLY]")?.hasAttribute("disabled")).toBe(false);
    expect(document.querySelector("[data-period-note]")).toBeNull();
  });

  it("treats every annual price as an upgrade on a monthly subscription", async () => {
    const h = harness(owner(ACTIVE, { [`POST ${PLAN}/checkout-sessions`]: SESSION_OK }));
    await openList(h);
    click("[data-period=ANNUAL]");
    expect(action("STARTER")).toBe("Subir a Starter");
    expect(action("PRO")).toBe("Pasar a pago anual");
    expect(action("TEAM")).toBe("Subir a Equipo");
    click("[data-change-to=PRO]");
    await settle();
    expect(h.sent(`POST ${PLAN}/checkout-sessions`)).toEqual({ offer: "PRO", period: "ANNUAL" });
    expect(h.go).toHaveBeenCalledWith("/payment.html#s=cs_4f9a8b7c6d");
  });

  it("keeps an annual subscription on annual prices and says why", async () => {
    const h = harness(subscribed({ period: "ANNUAL", amount: 199900, listAmount: 199900 }));
    await openList(h);
    expect(document.querySelector("[data-period=ANNUAL]")?.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector("[data-period=MONTHLY]")?.hasAttribute("disabled")).toBe(true);
    expect(textOf("[data-period-note]")).toBe("Un plan anual no puede volver a pago mensual desde aquí.");
    expect(action("STARTER")).toBe("Bajar a Starter");
    expect(action("PRO")).toBe("Tu plan");
    expect(action("TEAM")).toBe("Subir a Equipo");
  });

  it("upgrades with one click: a checkout session without a code, then the payment page", async () => {
    const h = harness(owner(ACTIVE, { [`POST ${PLAN}/checkout-sessions`]: SESSION_OK }));
    await openList(h);
    click("[data-change-to=TEAM]");
    await settle();
    expect(h.sent(`POST ${PLAN}/checkout-sessions`)).toEqual({ offer: "TEAM", period: "MONTHLY" });
    expect(h.go).toHaveBeenCalledWith("/payment.html#s=cs_4f9a8b7c6d");
    expect(document.querySelector("[data-confirm-downgrade]")).toBeNull();
  });

  it("asks before scheduling a downgrade, and can go back", async () => {
    const h = harness(owner());
    await openList(h);
    click("[data-change-to=STARTER]");
    expect(textOf("[data-confirm-downgrade=STARTER] p")).toBe("Bajas a Starter el 5 ene 2027. Hasta entonces mantienes Pro. Desde esa fecha pagas $9.990 /mes.");
    expect([...document.querySelectorAll("[data-confirm-downgrade=STARTER] button")].map((b) => b.textContent)).toEqual(["Bajar a Starter", "Volver"]);
    expect(h.calls.some((c) => c.key.startsWith("POST"))).toBe(false);
    click("[data-confirm-downgrade=STARTER] .btn-secondary");
    expect(document.querySelector("[data-confirm-downgrade]")).toBeNull();
    expect(action("STARTER")).toBe("Bajar a Starter");
  });

  it("schedules the downgrade and shows it on the current plan", async () => {
    const h = harness(owner(ACTIVE, { [`POST ${PLAN}/subscription/change`]: { status: 200, body: { ...SUBSCRIPTION, scheduledChange: SCHEDULED } } }));
    await openList(h);
    click("[data-change-to=STARTER]");
    click("[data-confirm-change=STARTER]");
    await settle();
    expect(h.sent(`POST ${PLAN}/subscription/change`)).toEqual({ offer: "STARTER" });
    expect(textOf("[data-current]")).toContain("Cambia a Starter el 5 ene 2027. Desde esa fecha pagas $9.990 /mes.");
    expect(textOf("[data-current]")).not.toContain("Próximo cobro");
    expect(textOf("[data-keep-plan]")).toBe("Mantener Pro");
    expect(document.querySelector("[data-choose]")).toBeNull();
  });

  it("keeps the current plan by dropping the scheduled change", async () => {
    const h = harness(subscribed({ scheduledChange: SCHEDULED }, { [`POST ${PLAN}/subscription/change/cancel`]: { status: 200, body: { ...SUBSCRIPTION, scheduledChange: null } } }));
    await startAccount(document, h.deps);
    expect(textOf("[data-current]")).toContain("Cambia a Starter el 5 ene 2027");
    click("[data-keep-plan]");
    await settle();
    expect(h.calls.some((c) => c.key === `POST ${PLAN}/subscription/change/cancel`)).toBe(true);
    expect(textOf("[data-current]")).not.toContain("Cambia a");
    expect(textOf("[data-current]")).toContain("Próximo cobro: $19.990");
    expect(document.querySelector("[data-keep-plan]")).toBeNull();
  });

  it("still allows upgrading or another downgrade while a change is scheduled", async () => {
    const h = harness(subscribed({ scheduledChange: { ...SCHEDULED, offer: { code: "STARTER", name: "Starter" } } }));
    await openList(h);
    expect(action("STARTER")).toBe("Desde el 5 ene 2027");
    expect(action("TEAM")).toBe("Subir a Equipo");
    click("[data-period=ANNUAL]");
    expect(action("STARTER")).toBe("Subir a Starter");
  });

  it("asks for the confirmation when the platform says the change is not an upgrade", async () => {
    const h = harness(subscribed({ listAmount: 5000 }, { [`POST ${PLAN}/checkout-sessions`]: { status: 409, body: { error: "x", code: "change_not_upgrade" } } }));
    await openList(h);
    expect(action("STARTER")).toBe("Subir a Starter");
    click("[data-change-to=STARTER]");
    await settle();
    expect(h.go).not.toHaveBeenCalled();
    expect(document.querySelector("[data-alert]")).toBeNull();
    expect(shown("[data-confirm-downgrade=STARTER]")).toBe(true);
  });

  it("goes to the payment page when the platform says the downgrade needs payment", async () => {
    const h = harness(owner(ACTIVE, {
      [`POST ${PLAN}/subscription/change`]: { status: 409, body: { error: "x", code: "change_requires_payment" } },
      [`POST ${PLAN}/checkout-sessions`]: SESSION_OK,
    }));
    await openList(h);
    click("[data-change-to=STARTER]");
    click("[data-confirm-change=STARTER]");
    await settle();
    await settle();
    expect(h.sent(`POST ${PLAN}/checkout-sessions`)).toEqual({ offer: "STARTER", period: "MONTHLY" });
    expect(h.go).toHaveBeenCalledWith("/payment.html#s=cs_4f9a8b7c6d");
    expect(document.querySelector("[data-alert]")).toBeNull();
  });

  it("shows other refusals of a change in Spanish", async () => {
    const h = harness(owner(ACTIVE, {
      [`POST ${PLAN}/subscription/change`]: { status: 409, body: { error: "x", code: "subscription_not_active" } },
      [`POST ${PLAN}/checkout-sessions`]: { status: 422, body: { error: "x", code: "amount_below_minimum" } },
    }));
    await openList(h);
    click("[data-change-to=STARTER]");
    click("[data-confirm-change=STARTER]");
    await settle();
    expect(textOf("[data-alert]")).toBe("No se pudo cambiar el planTu suscripción no está activa, así que no puedes cambiar de plan.");
    click("[data-change-to=TEAM]");
    await settle();
    expect(textOf("[data-alert]")).toBe("No se pudo preparar el pagoLo que pagas hoy queda bajo el mínimo que acepta el medio de pago. Escríbenos para hacer el cambio.");
    expect(h.go).not.toHaveBeenCalled();
  });

  it("offers no change of plan on a subscription past due or cancelled", async () => {
    for (const status of ["PAST_DUE", "CANCELED"]) {
      const h = harness(owner({ ...ACTIVE, status, validUntil: "2026-12-20T12:00:00" }, { [`GET ${PLAN}/subscription`]: { status: 200, body: { ...SUBSCRIPTION, status, scheduledChange: SCHEDULED } } }));
      await startAccount(document, h.deps);
      expect(document.querySelector("[data-change-to]")).toBeNull();
      expect(document.querySelector("[data-keep-plan]")).toBeNull();
      expect(document.querySelectorAll("[data-contract]").length).toBeGreaterThan(0);
      document.documentElement.innerHTML = html.replace(/^<!doctype html>/i, "").replaceAll(/<link rel="stylesheet"[^>]*>/g, "");
    }
  });
});

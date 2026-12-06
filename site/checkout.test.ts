// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { brickSettings, parseSession, scheduleOf, sessionIdFrom, startCheckout, type CardData, type Deps, type MercadoPagoCtor } from "./checkout";
import catalog from "./offers.json";
import html from "./payment.html?raw";
import tauri from "../src-tauri/tauri.conf.json";

const API = "https://api.example.com";
const ID = "cs_4f9a8b7c6d";
const SESSION = {
  status: "OPEN",
  organization: { name: "Planta Norte" },
  offer: { code: "PRO", name: "Pro", description: null },
  period: "MONTHLY",
  currency: "CLP",
  listAmount: 19990,
  firstAmount: 450,
  intro: { amount: 450, months: 3 }, promoCode: "BETA",
  payerEmail: "persona@example.com",
  publicKey: "TEST-public-key",
  locale: "es-CL",
};
const NOW = new Date(2026, 11, 5, 12);
const CHANGE = { ...SESSION, offer: { code: "TEAM", name: "Equipo", description: null }, listAmount: 59990, firstAmount: 53490, intro: null, promoCode: null, change: { from: { code: "PRO", name: "Pro" }, credit: 6500 } };

type Answer = { status: number; body?: unknown } | (() => never);

function harness(answers: Record<string, Answer>, sdk: "ok" | "fails" = "ok") {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const key = `${init?.method ?? "GET"} ${url.replace(API, "")}`;
    const answer = answers[key];
    if (!answer) return new Response(null, { status: 404 });
    if (typeof answer === "function") return answer();
    return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), { status: answer.status });
  });
  const brick = { settings: null as null | { initialization: unknown; customization: { paymentMethods: unknown }; callbacks: { onReady(): void; onError(e: unknown): void; onSubmit(c: CardData): Promise<void> } }, unmount: vi.fn(), key: "", locale: "" };
  const Ctor = function (this: unknown, key: string, options: { locale: string }) {
    brick.key = key;
    brick.locale = options.locale;
    return {
      bricks: () => ({
        create: async (_kind: string, _container: string, settings: NonNullable<typeof brick.settings>) => {
          brick.settings = settings;
          return { unmount: brick.unmount };
        },
      }),
    };
  } as unknown as MercadoPagoCtor;
  const loadSdk = vi.fn(async () => {
    if (sdk === "fails") throw new Error("sdk_load_failed");
    return Ctor;
  });
  const deps: Deps = { api: API, fetch: fetchFn as unknown as typeof fetch, loadSdk, now: () => NOW };
  return { deps, calls, brick, loadSdk };
}

const session = (over: Record<string, unknown> = {}) => ({ [`GET /api/v1/products/trama/checkout-sessions/${ID}`]: { status: 200, body: { ...SESSION, ...over } } });
const offers = { "GET /api/v1/products/trama/offers": { status: 200, body: catalog } };
const payAnswer = (status: number, body: unknown) => ({ [`POST /api/v1/products/trama/checkout-sessions/${ID}/pay`]: { status, body } });

const state = () => document.querySelector<HTMLElement>("[data-checkout]")!.dataset.state;
const visible = (sel: string) => {
  const el = document.querySelector<HTMLElement>(sel);
  return !!el && !el.hidden;
};
const textOf = (sel: string) => document.querySelector(sel)?.textContent?.replaceAll(/\s+/g, " ").trim() ?? "";
const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
const CARD = { token: "tok_123", issuer_id: "310", payment_method_id: "visa", payer: { email: "boleta@example.com", identification: { type: "RUT", number: "11111111-1" } } };

async function ready(answers: Record<string, Answer>) {
  const h = harness({ ...session(), ...offers, ...answers });
  await startCheckout(document, `#s=${ID}`, h.deps);
  h.brick.settings!.callbacks.onReady();
  await settle();
  return h;
}

beforeEach(() => {
  document.body.innerHTML = html.slice(html.indexOf("<body>") + 6, html.indexOf("</body>"));
});

describe("the session id", () => {
  it("comes from the fragment only, and only as a plain token", () => {
    expect(sessionIdFrom(`#s=${ID}`)).toBe(ID);
    expect(sessionIdFrom(`#x=1&s=${ID}`)).toBe(ID);
    expect(sessionIdFrom("")).toBeNull();
    expect(sessionIdFrom("#s=../../api")).toBeNull();
    expect(sessionIdFrom("#s=abc")).toBeNull();
  });

  it("is never read from the query string", async () => {
    const h = harness({ ...session() });
    await startCheckout(document, `?s=${ID}`, h.deps);
    expect(h.calls).toHaveLength(0);
    expect(visible("[data-panel=expired]")).toBe(true);
  });
});

describe("the order summary", () => {
  it("parses a session and refuses an open one without a public key", () => {
    expect(parseSession(SESSION)).toMatchObject({ offer: { code: "PRO", name: "Pro" }, intro: { amount: 450, months: 3 }, publicKey: "TEST-public-key" });
    expect(parseSession({ ...SESSION, publicKey: "" })).toBeNull();
    expect(parseSession({ ...SESSION, status: "PAID", publicKey: "" })).not.toBeNull();
  });

  it("lists today's charge, the intro months and the list price", () => {
    const rows = scheduleOf(parseSession(SESSION)!, NOW).map((r) => `${r.label} | ${r.amount}`.replaceAll(/\s/g, " "));
    expect(rows).toEqual(["Hoy pagas | $450", "5 ene y 5 feb | $450", "Desde el 5 mar 2027 | $19.990 /mes"]);
    const annual = scheduleOf(parseSession({ ...SESSION, period: "ANNUAL", intro: null, listAmount: 199900, firstAmount: 199900 })!, NOW).map((r) => `${r.label} | ${r.amount}`.replaceAll(/\s/g, " "));
    expect(annual).toEqual(["Hoy pagas | $199.900", "Desde el 5 dic 2027 | $199.900 /año"]);
  });

  it("reads a change of plan and ignores one without the previous plan or credit", () => {
    const change = { from: { code: "STARTER", name: "Starter" }, credit: 6500 };
    expect(parseSession({ ...SESSION, change })?.change).toEqual(change);
    expect(parseSession({ ...SESSION, change: { from: { code: "STARTER" }, credit: 0 } })?.change).toEqual({ from: { code: "STARTER", name: "STARTER" }, credit: 0 });
    expect(parseSession(SESSION)?.change).toBeNull();
    expect(parseSession({ ...SESSION, change: { from: null, credit: 6500 } })?.change).toBeNull();
    expect(parseSession({ ...SESSION, change: { from: change.from, credit: -1 } })?.change).toBeNull();
  });

  it("lists the credit of a change before today's charge and the list price one period from today", () => {
    const s = parseSession({ ...CHANGE, period: "ANNUAL", listAmount: 599900, firstAmount: 510000, change: { ...CHANGE.change, credit: 89900 } })!;
    const rows = scheduleOf(s, NOW).map((r) => `${r.label} | ${r.amount}`.replaceAll(/\s/g, " "));
    expect(rows).toEqual(["Crédito por días no usados de Pro | −$89.900", "Hoy pagas | $510.000", "Desde el 5 dic 2027 | $599.900 /año"]);
    expect(scheduleOf(s, NOW).map((r) => !!r.today)).toEqual([false, true, false]);
  });

  it("uses the last day when a billing month is shorter", () => {
    const rows = scheduleOf(parseSession({ ...SESSION, intro: null })!, new Date(2026, 0, 31, 12));
    expect(rows[1]?.label).toBe("Desde el 28 feb 2026");
  });
});

describe("the payment page", () => {
  it("shows the order and the card form with the session's key, email and amount", async () => {
    const { brick, calls } = await ready({});
    expect(state()).toBe("ready");
    expect(textOf("[data-title]")).toBe("Contratar Pro");
    expect(textOf("[data-org]")).toBe("Planta Norte");
    expect(textOf("[data-promo-text]")).toBe("Código BETA: $450 /mes por 3 meses, luego $19.990 /mes");
    expect(textOf("[data-limits]")).toContain("20pizarras compartidas");
    expect(textOf("[data-features]")).toContain("Conexión a ModularIoT");
    expect(brick.key).toBe("TEST-public-key");
    expect(brick.locale).toBe("es-CL");
    expect(brick.settings!.initialization).toEqual({ amount: 450, payer: { email: "persona@example.com" } });
    expect(brick.settings!.customization.paymentMethods).toEqual({ maxInstallments: 1 });
    expect(visible("[data-view=brick]")).toBe(true);
    expect(visible("[data-view=loading]")).toBe(false);
    expect(calls.every((c) => c.init?.credentials === "omit")).toBe(true);
  });

  it("activates the plan with the card token and nothing else from the card", async () => {
    const h = await ready(payAnswer(200, { status: "ACTIVE" }));
    await h.brick.settings!.callbacks.onSubmit(CARD);
    const sent = JSON.parse(String(h.calls.find((c) => c.init?.method === "POST")!.init!.body));
    expect(sent).toEqual({ cardToken: "tok_123", payerEmail: "boleta@example.com" });
    expect(state()).toBe("success");
    expect(textOf("[data-success-title]")).toBe("Tu plan Pro está activo");
    expect(textOf("[data-success-body]")).toBe("Cobramos $450 a tu tarjeta. Vuelve a Trama: ya puedes usarla.");
    expect(document.querySelector<HTMLAnchorElement>("[data-open-app]")?.getAttribute("href")).toBe(`${tauri.plugins["deep-link"].desktop.schemes[0]}://`);
    expect(document.querySelector("[data-view=success] [data-account-link]")?.getAttribute("href")).toBe("/account.html");
    expect(h.brick.unmount).toHaveBeenCalled();
  });

  it("presents a change of plan: title, credit, today's charge, the note and the button", async () => {
    const h = harness({ [`GET /api/v1/products/trama/checkout-sessions/${ID}`]: { status: 200, body: CHANGE }, ...offers });
    await startCheckout(document, `#s=${ID}`, h.deps);
    h.brick.settings!.callbacks.onReady();
    await settle();
    expect(textOf("[data-title]")).toBe("Cambiar a Equipo");
    expect(document.title).toBe("Cambiar a Equipo");
    const rows = [...document.querySelectorAll("[data-schedule] .row")].map((r) => r.textContent!.replaceAll(/\s/g, " "));
    expect(rows).toEqual(["Crédito por días no usados de Pro−$6.500", "Hoy pagas$53.490", "Desde el 5 ene 2027$59.990 /mes"]);
    expect(document.querySelector("[data-schedule] .row.today")?.textContent?.replaceAll(/\s/g, " ")).toBe("Hoy pagas$53.490");
    expect(visible("[data-change]")).toBe(true);
    expect(textOf("[data-change]")).toBe("Cambio de plan Reemplaza tu suscripción actual. Tu fecha de cobro pasa a ser hoy.");
    expect(visible("[data-promo]")).toBe(false);
    const settings = h.brick.settings as unknown as { initialization: { amount: number }; customization: { visual: { texts: { formSubmit: string } } } };
    expect(settings.initialization.amount).toBe(53490);
    expect(settings.customization.visual.texts.formSubmit).toBe("Cambiar a Equipo");
  });

  it("says the organization now has the new plan after paying a change", async () => {
    const h = harness({ [`GET /api/v1/products/trama/checkout-sessions/${ID}`]: { status: 200, body: CHANGE }, ...offers, ...payAnswer(200, { status: "ACTIVE" }) });
    await startCheckout(document, `#s=${ID}`, h.deps);
    h.brick.settings!.callbacks.onReady();
    await h.brick.settings!.callbacks.onSubmit(CARD);
    expect(state()).toBe("success");
    expect(textOf("[data-success-title]")).toBe("Ya tienes Equipo.");
  });

  it("keeps the purchase texts and hides the change note without a change", async () => {
    const { brick } = await ready({});
    expect(visible("[data-change]")).toBe(false);
    expect((brick.settings as unknown as { customization: { visual: { texts: { formSubmit: string } } } }).customization.visual.texts.formSubmit).toBe("Contratar Pro");
  });

  it("hides the Brick's own title, keeps labels in sentence case and takes the page's colours", () => {
    const tokens: Record<string, string> = { action: "#13273d", "action-text": "#ffffff" };
    const settings = brickSettings(parseSession(SESSION)!, { onReady: () => {}, onError: () => {}, onSubmit: async () => {} }, (n) => tokens[n] ?? "");
    const { visual } = settings.customization;
    expect(visual.hideFormTitle).toBe(true);
    expect(visual.texts).not.toHaveProperty("formTitle");
    expect(visual.style.customVariables).toMatchObject({ formInputsTextTransform: "none", baseColor: "#13273d", buttonTextColor: "#ffffff" });
    expect(visual.style.customVariables).not.toHaveProperty("textPrimaryColor");
  });

  it("says the link expired when the subscription changed while paying", async () => {
    const h = await ready(payAnswer(409, { error: "x", code: "session_outdated" }));
    await h.brick.settings!.callbacks.onSubmit(CARD);
    expect(state()).toBe("expired");
  });

  it("says the payment is being confirmed when the platform answers checkout_pending", async () => {
    const h = await ready(payAnswer(409, { code: "checkout_pending" }));
    await h.brick.settings!.callbacks.onSubmit(CARD);
    expect(state()).toBe("pending");
    expect(textOf("[data-view=pending]")).toContain("Trama se activará en unos minutos");
  });

  it("requires the platform to confirm activation", async () => {
    const h = await ready(payAnswer(200, {}));
    await expect(h.brick.settings!.callbacks.onSubmit(CARD)).rejects.toThrow();
    expect(state()).toBe("error");
  });

  it("does not blame the card when the provider refuses the charge", async () => {
    const h = await ready(payAnswer(422, { error: "The charge was not accepted", code: "charge_rejected" }));
    await expect(h.brick.settings!.callbacks.onSubmit(CARD)).rejects.toThrow();
    expect(state()).toBe("error");
    expect(textOf("[data-alert]")).toContain("El medio de pago no aceptó el cobro.");
  });

  it("explains a rejected card in Spanish only, without the provider's text, and keeps the form", async () => {
    const h = await ready(payAnswer(422, { error: "The card was not authorized", code: "card_rejected" }));
    await expect(h.brick.settings!.callbacks.onSubmit(CARD)).rejects.toThrow();
    expect(state()).toBe("rejected");
    expect(textOf("[data-alert]")).toBe("No se pudo autorizar la tarjeta No se hizo ningún cobro. Revisa los datos o usa otra tarjeta.");
    expect(textOf("[data-checkout]")).not.toContain("not authorized");
    expect(visible("[data-view=brick]")).toBe(true);
    expect(h.brick.unmount).not.toHaveBeenCalled();
  });

  it("says the link expired when the session was already used", async () => {
    const h = await ready(payAnswer(409, { error: "x", code: "session_used" }));
    await h.brick.settings!.callbacks.onSubmit(CARD);
    expect(state()).toBe("expired");
    expect(visible("[data-panel=expired]")).toBe(true);
    expect(visible("[data-panel=checkout]")).toBe(false);
    expect(h.brick.unmount).toHaveBeenCalled();
  });

  it("says the link expired when the session is unknown", async () => {
    const h = harness({});
    await startCheckout(document, `#s=${ID}`, h.deps);
    expect(state()).toBe("expired");
    expect(textOf("[data-panel=expired]")).toBe("Este enlace de pago venció Elige tu plan otra vez en tu cuenta. Ir a tu cuenta");
    expect(document.querySelector("[data-panel=expired] [data-account-link]")?.getAttribute("href")).toBe("/account.html");
    expect(h.loadSdk).not.toHaveBeenCalled();
  });

  it("shows a paid session as active without loading the card form", async () => {
    const h = harness({ ...session({ status: "PAID" }) });
    await startCheckout(document, `#s=${ID}`, h.deps);
    expect(state()).toBe("success");
    expect(h.loadSdk).not.toHaveBeenCalled();
  });

  it("offers a retry when the Mercado Pago SDK does not load", async () => {
    const h = harness({ ...session() }, "fails");
    await startCheckout(document, `#s=${ID}`, h.deps);
    expect(state()).toBe("sdk-failed");
    expect(visible("[data-view=sdk-failed]")).toBe(true);
    document.querySelector<HTMLButtonElement>("[data-retry-sdk]")!.click();
    await settle();
    expect(h.loadSdk).toHaveBeenCalledTimes(2);
  });

  it("offers a retry when the platform cannot be reached", async () => {
    const h = harness({ [`GET /api/v1/products/trama/checkout-sessions/${ID}`]: () => { throw new TypeError("offline"); } });
    await startCheckout(document, `#s=${ID}`, h.deps);
    expect(state()).toBe("unreachable");
    expect(visible("[data-retry-session]")).toBe(true);
  });
});

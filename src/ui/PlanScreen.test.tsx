// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BillingError, parseOffers, parsePlan, type Plan, type PlanApi, type Subscription } from "../platform/plan";
import { MAX_CHECKS, paid, PlanPicker, waitBefore, type PlanPickerProps } from "./PlanPicker";
import { nextCharge, PlanScreen, type PlanScreenProps } from "./PlanScreen";
import { statusText } from "./planText";

const LIMITS = { STARTER: [1, 3, 10, 60], PRO: [1, 20, 50, 10], TEAM: [5, null, null, 10] } as const;
const limits = (l: readonly (number | null)[]) => ({ members: l[0], sharedBoards: l[1], invitedReaders: l[2], minRefreshSeconds: l[3] });
const OFFERS = parseOffers([
  { code: "STARTER", name: "Starter", monthlyPrice: 9990, annualPrice: 99900, limits: limits(LIMITS.STARTER), features: { platformConnection: false }, sortOrder: 10, purchasable: true },
  { code: "PRO", name: "Pro", monthlyPrice: 19990, annualPrice: 199900, limits: limits(LIMITS.PRO), features: { platformConnection: true, emailSupport: true }, sortOrder: 20, purchasable: true },
  { code: "TEAM", name: "Equipo", monthlyPrice: 59990, annualPrice: 599900, limits: limits(LIMITS.TEAM), features: { platformConnection: true, teams: true }, sortOrder: 30, purchasable: true },
  { code: "ENTERPRISE", name: "Enterprise", monthlyPrice: null, annualPrice: null, limits: limits([null, null, null, null]), features: { saml: true }, sortOrder: 40, purchasable: false },
]);

const plan = (over: Record<string, unknown> = {}): Plan =>
  parsePlan({ product: "trama", status: "ACTIVE", offer: { code: "STARTER", name: "Starter" }, limits: limits(LIMITS.STARTER), features: {}, validUntil: "2027-01-01T12:00:00Z", source: "SUBSCRIPTION", ...over })!;
const NONE = parsePlan({ status: "NONE" })!;
const SUBSCRIPTION: Subscription = { status: "ACTIVE", offer: { code: "STARTER", name: "Starter" }, period: "MONTHLY", amount: 450, listAmount: 9990, validUntil: "2027-01-01T12:00:00Z", introPrice: 450, introUntil: "2027-03-01T12:00:00Z" };

function fakeApi(over: Partial<PlanApi> = {}) {
  const api: PlanApi = {
    offers: vi.fn(async () => OFFERS),
    plan: vi.fn(async () => NONE),
    owner: vi.fn(async () => true),
    owned: vi.fn(async () => ["planta-norte"]),
    checkout: vi.fn(async () => "https://pay.example.com/abc"),
    trial: vi.fn(async () => plan({ status: "TRIAL", offer: { code: "PRO", name: "Pro" }, source: "TRIAL" })),
    checkPromo: vi.fn(async () => ({ code: "BETA", offers: ["STARTER", "PRO"], introPrice: 450, introMonths: 3 })),
    subscription: vi.fn(async () => SUBSCRIPTION),
    cancel: vi.fn(async () => ({ ...SUBSCRIPTION, status: "CANCELED" })),
    ...over,
  };
  return api;
}

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const flush = () => act(async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
});
const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === text) as HTMLButtonElement | undefined;
const click = async (text: string) => {
  const b = button(text);
  if (!b) throw new Error(`no button ${text}: ${[...host.querySelectorAll("button")].map((x) => x.textContent).join(", ")}`);
  await act(async () => b.click());
  await flush();
};
const type = async (selector: string, value: string) => {
  const input = host.querySelector<HTMLInputElement>(selector)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

describe("Tu plan", () => {
  const usage = async () => ({ boards: 2, sharedBoards: 1 });
  async function mount(props: Partial<PlanScreenProps>) {
    await act(async () => root.render(<PlanScreen plan={plan()} stale={false} organization="norte" usage={usage} api={fakeApi()} onChangePlan={() => {}} onPlan={() => {}} {...props} />));
    await flush();
  }
  const rows = () => [...host.querySelectorAll(".plan-row")].map((r) => [r.querySelector(".plan-row-label")?.textContent, r.querySelector(".plan-row-value")?.textContent]);

  it("shows the offer, each limit that still exists against use, and the next charge", async () => {
    await mount({});
    expect(host.querySelector(".plan-tier")?.textContent).toBe("Starter");
    expect(rows()).toEqual([
      ["Pizarras compartidas", "1 de 3"],
      ["Lectores invitados", "hasta 10"],
      ["Miembros", "hasta 1"],
      ["Actualización más frecuente", "cada 60 s"],
    ]);
    expect(host.textContent).not.toMatch(/Nodos|Pizarras(?! compartidas)/);
    expect(host.textContent).toContain("Próximo cobro: $450 el 1 de enero de 2027 · luego $9.990 /mes");
    expect(button("Cambiar plan")).toBeDefined();
  });

  it("compares the offers sold online with prices, and Enterprise apart", async () => {
    await mount({});
    const head = [...host.querySelectorAll(".tier-table thead th")].map((th) => th.textContent);
    expect(head).toEqual(["Límite", "StarterTu plan", "Pro", "Equipo"]);
    const cells = (i: number) => [...[...host.querySelectorAll(".tier-table tbody tr")][i].querySelectorAll("td")].map((td) => td.textContent);
    expect(cells(0)).toEqual(["$9.990 /mes", "$19.990 /mes", "$59.990 /mes"]);
    expect(cells(1)).toEqual(["hasta 3", "hasta 20", "Sin límite"]);
    expect(host.querySelector(".tier-enterprise")?.textContent).toContain("Hablemos");
  });

  it("cancels the subscription only after a confirmation, then reads the plan again", async () => {
    const onPlan = vi.fn();
    const canceled = plan({ status: "CANCELED" });
    const api = fakeApi({ plan: vi.fn(async () => canceled) });
    await mount({ api, onPlan });
    await click("Cancelar suscripción");
    expect(api.cancel).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Mantienes el acceso hasta el 1 de enero de 2027");
    await click("No, mantener");
    expect(host.querySelector(".plan-confirm")).toBeNull();
    await click("Cancelar suscripción");
    await click("Cancelar suscripción");
    expect(api.cancel).toHaveBeenCalledOnce();
    expect(onPlan).toHaveBeenCalledWith(canceled);
  });

  it("hides Cambiar plan and Cancelar from a member", async () => {
    const api = fakeApi({ owner: vi.fn(async () => false) });
    await mount({ api });
    expect(button("Cambiar plan")).toBeUndefined();
    expect(button("Cancelar suscripción")).toBeUndefined();
    expect(api.subscription).not.toHaveBeenCalled();
  });

  it("describes each status", () => {
    const now = new Date("2026-12-01T12:00:00Z");
    expect(statusText(plan({ status: "TRIAL", trialEndsAt: "2026-12-15T12:00:00Z" }), now)).toBe("Prueba hasta el 15 de diciembre");
    expect(statusText(plan({ status: "PAST_DUE" }), now)).toBe("Pago pendiente. Mantienes el acceso hasta el 1 de enero de 2027.");
    expect(statusText(plan({ status: "CANCELED" }), now)).toBe("Cancelado. Mantienes el acceso hasta el 1 de enero de 2027.");
    expect(statusText(plan({ source: "PROMO", validUntil: "2026-12-31T12:00:00Z" }), now)).toBe("Promoción hasta el 31 de diciembre");
    expect(statusText(plan(), now)).toBe("Se renueva el 1 de enero de 2027");
    expect(nextCharge({ ...SUBSCRIPTION, status: "CANCELED" })).toBeNull();
  });

  it("shows the last known plan without network, and says so", async () => {
    await mount({ stale: true, api: null });
    expect(host.textContent).toContain("Sin conexión. Se muestra el último plan conocido.");
    await mount({ plan: null, stale: true });
    expect(host.textContent).toBe("No se pudo leer tu plan. Revisa tu conexión e inténtalo más tarde.");
  });
});

describe("Elige tu plan", () => {
  const instant = async () => {};
  async function mount(props: Partial<PlanPickerProps> = {}) {
    const onPlan = vi.fn();
    const open = vi.fn();
    const api = props.api ?? fakeApi();
    await act(async () => root.render(<PlanPicker api={api} organization="Planta Norte" onPlan={onPlan} onSignOut={() => {}} open={open} wait={instant} {...props} />));
    await flush();
    return { onPlan, open, api };
  }
  const cards = () => [...host.querySelectorAll(".offer")].map((c) => [c.querySelector(".offer-name")?.textContent, c.querySelector(".offer-price")?.textContent]);

  it("lists the offers sold online, monthly by default, with Pro recommended", async () => {
    await mount();
    expect(cards()).toEqual([["Starter", "$9.990 /mes"], ["Pro", "$19.990 /mes"], ["Equipo", "$59.990 /mes"]]);
    expect(host.querySelector(".offer.recommended .offer-badge")?.textContent).toBe("Recomendado");
    await click("Anual");
    expect(cards()[1]).toEqual(["Pro", "$199.900 /año"]);
    expect(button("Cerrar sesión")).toBeDefined();
  });

  it("contracts an offer, opens the payment in the browser and waits for the plan", async () => {
    const paid = plan({ offer: { code: "PRO", name: "Pro" } });
    const answers = [NONE, NONE, paid];
    const api = fakeApi({ plan: vi.fn(async () => answers.shift() ?? paid) });
    const { onPlan, open } = await mount({ api });
    await click("Contratar Pro");
    await flush();
    expect(api.checkout).toHaveBeenCalledWith("PRO", "MONTHLY", undefined);
    expect(open).toHaveBeenCalledWith("https://pay.example.com/abc");
    expect(onPlan).toHaveBeenCalledWith(paid);
    expect(api.plan).toHaveBeenCalledTimes(3);
  });

  it("says when the payment is not seen yet on Ya pagué", async () => {
    let release = () => {};
    const api = fakeApi();
    await mount({ api, wait: () => new Promise<void>((r) => (release = r)) });
    await click("Contratar Starter");
    expect(host.textContent).toContain("Completa el pago en el navegador");
    await click("Ya pagué");
    expect(host.textContent).toContain("Aún no vemos el pago");
    release();
    expect(waitBefore(0)).toBe(3000);
    expect(waitBefore(MAX_CHECKS)).toBe(30_000);
  });

  it("applies a promo code to the matching cards and sends it on a monthly checkout", async () => {
    const { api } = await mount();
    await type(".picker-promo input", "beta");
    await act(async () => host.querySelector<HTMLFormElement>(".picker-promo")!.requestSubmit());
    await flush();
    expect(api.checkPromo).toHaveBeenCalledWith("beta");
    expect(cards()).toEqual([
      ["Starter", "$450 /mes $9.990Por 3 meses, luego $9.990 /mes"],
      ["Pro", "$450 /mes $19.990Por 3 meses, luego $19.990 /mes"],
      ["Equipo", "$59.990 /mes"],
    ]);
    await click("Contratar Pro");
    expect(api.checkout).toHaveBeenCalledWith("PRO", "MONTHLY", "BETA");
  });

  it("shows why a code is refused", async () => {
    const api = fakeApi({ checkPromo: vi.fn(async () => { throw new BillingError(422, "promo_code_invalid", "Ese código no es válido o ya venció."); }) });
    await mount({ api });
    await type(".picker-promo input", "nada");
    await act(async () => host.querySelector<HTMLFormElement>(".picker-promo")!.requestSubmit());
    await flush();
    expect(host.textContent).toContain("Ese código no es válido o ya venció.");
  });

  it("starts the trial, and hides it once the platform says it is gone", async () => {
    const { onPlan } = await mount();
    await click("Probar 14 días");
    expect(onPlan).toHaveBeenCalledWith(expect.objectContaining({ status: "TRIAL" }));
    const used = fakeApi({ trial: vi.fn(async () => { throw new BillingError(409, "trial_used", "Tu organización ya usó su prueba."); }) });
    await mount({ api: used });
    await click("Probar 14 días");
    expect(button("Probar 14 días")).toBeUndefined();
    expect(host.textContent).toContain("Tu organización ya usó su prueba.");
  });

  it("tells a member to ask the owner and offers no purchase", async () => {
    await mount({ api: fakeApi({ owner: vi.fn(async () => false) }) });
    expect(cards()).toHaveLength(3);
    expect([...host.querySelectorAll("button")].some((b) => b.textContent?.startsWith("Contratar"))).toBe(false);
    expect(host.querySelector(".picker-promo")).toBeNull();
    expect(host.textContent).toContain("Solo el dueño de la organización");
  });

  it("explains billing_unavailable in plain words and links Enterprise to the quote form", async () => {
    const api = fakeApi({ checkout: vi.fn(async () => { throw new BillingError(503, "billing_unavailable", "Por ahora no se pueden contratar planes desde Trama. Inténtalo más tarde."); }) });
    const { open } = await mount({ api });
    await click("Contratar Equipo");
    expect(host.querySelector("[role=alert]")?.textContent).toBe("Por ahora no se pueden contratar planes desde Trama. Inténtalo más tarde.");
    await click("Enterprise");
    await click("Hablemos");
    expect(open).toHaveBeenCalledWith("https://modulariot.com/contacto?intent=cotizar");
  });

  it("finishes a checkout only on a plan that differs from the one before it", () => {
    const starter = plan();
    expect(paid(starter, "STARTER")).toBe(true);
    expect(paid(starter, "STARTER", starter), "the same plan, read again").toBe(false);
    expect(paid(plan({ validUntil: "2027-12-01T12:00:00Z" }), "STARTER", starter)).toBe(true);
    expect(paid(plan({ offer: { code: "PRO", name: "Pro" } }), "PRO", starter)).toBe(true);
    expect(paid(NONE, "STARTER")).toBe(false);
  });

  it("offers Volver and no trial when changing an existing plan", async () => {
    const onClose = vi.fn();
    await mount({ onSignOut: undefined, onClose });
    expect(host.querySelector("h1")?.textContent).toBe("Cambiar plan");
    expect(button("Probar 14 días")).toBeUndefined();
    expect(button("Cerrar sesión")).toBeUndefined();
    await click("Volver");
    expect(onClose).toHaveBeenCalled();
  });
});

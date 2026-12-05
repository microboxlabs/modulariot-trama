// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BillingError, parseOffers, parsePlan, type Plan, type PlanApi, type Subscription } from "../platform/plan";
import { CHECK_EVERY, paid, PlanPicker, TRIAL_ENDED, type PlanPickerProps } from "./PlanPicker";
import { nextCharge, PlanScreen, type PlanScreenProps } from "./PlanScreen";
import { annualSaving, statusText, trialText } from "./planText";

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
    checkoutSession: vi.fn(async () => ({ id: "cs_4f9a8b7c6d", expiresAt: "2026-12-01T12:15:00Z" })),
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
    expect(statusText(plan({ status: "TRIAL", trialEndsAt: "2026-12-15T12:00:00Z" }), now)).toBe("Prueba hasta el 15 de diciembre, quedan 14 días");
    expect(statusText(plan({ status: "PAST_DUE" }), now)).toBe("Pago pendiente. Mantienes el acceso hasta el 1 de enero de 2027.");
    expect(statusText(plan({ status: "CANCELED" }), now)).toBe("Cancelado. Mantienes el acceso hasta el 1 de enero de 2027.");
    expect(statusText(plan({ source: "PROMO", validUntil: "2026-12-31T12:00:00Z" }), now)).toBe("Promoción hasta el 31 de diciembre");
    expect(statusText(plan(), now)).toBe("Se renueva el 1 de enero de 2027");
    expect(nextCharge({ ...SUBSCRIPTION, status: "CANCELED" })).toBeNull();
  });

  it("counts the days left of a trial", () => {
    const now = new Date("2026-12-01T12:00:00Z");
    const trial = (trialEndsAt: string | null) => plan({ status: "TRIAL", trialEndsAt, validUntil: trialEndsAt });
    expect(trialText(trial("2026-12-15T12:00:00Z"), now)).toBe("Prueba · 14 días");
    expect(trialText(trial("2026-12-02T09:00:00Z"), now)).toBe("Prueba · 1 día");
    expect(trialText(trial("2026-12-01T11:00:00Z"), now)).toBe("Prueba · último día");
    expect(trialText(trial(null), now)).toBe("Prueba");
    expect(trialText(plan(), now)).toBeNull();
    expect(trialText(null, now)).toBeNull();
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
  const ORGS = [{ slug: "planta-norte", name: "Planta Norte" }, { slug: "planta-sur", name: "Planta Sur" }, { slug: "taller", name: "Taller" }];
  async function mount(props: Partial<PlanPickerProps> = {}) {
    const onPlan = vi.fn();
    const open = vi.fn();
    const onSwitch = vi.fn();
    const payment = { close: vi.fn(), closedByPerson: () => {} };
    const openCheckout = vi.fn(async (_url: string, _title: string, onClosed: () => void) => {
      payment.closedByPerson = onClosed;
      return { close: payment.close };
    });
    const api = props.api ?? fakeApi();
    await act(async () => root.render(<PlanPicker api={api} organizations={ORGS.slice(0, 1)} active="planta-norte" onSwitch={onSwitch} onPlan={onPlan} onSignOut={() => {}} open={open} openCheckout={openCheckout} site="https://trama.example.com" wait={instant} {...props} />));
    await flush();
    return { onPlan, open, onSwitch, api, openCheckout, payment };
  }
  const cards = () => [...host.querySelectorAll(".offer")].map((c) => [c.querySelector(".offer-name")?.textContent, c.querySelector(".offer-price")?.textContent]);
  const annual = async () => {
    const input = host.querySelector<HTMLInputElement>(".picker-period input")!;
    await act(async () => input.click());
  };
  const member = () => host.querySelector(".picker-member")?.textContent ?? null;

  it("lists the offers sold online, monthly by default, with Pro recommended and its limits first", async () => {
    await mount();
    expect(cards()).toEqual([["Starter", "$9.990 /mes"], ["Pro", "$19.990 /mes"], ["Equipo", "$59.990 /mes"]]);
    expect(host.querySelector(".offer.recommended .offer-badge")?.textContent).toBe("Recomendado");
    const pro = host.querySelector('.offer[aria-label="Pro"]')!;
    expect([...pro.querySelectorAll(".offer-limits dd")].map((d) => d.textContent)).toEqual(["20", "50", "1", "cada 10 s"]);
    expect(pro.querySelector(".offer-limits dt")?.textContent).toBe("Pizarras compartidas");
    expect([...pro.querySelectorAll(".offer-features li")].map((d) => d.textContent)).toEqual(["Conexión a ModularIoT", "Soporte por correo"]);
    await annual();
    expect(cards()[1]).toEqual(["Pro", "$199.900 /añoEquivale a $16.658 /mes"]);
    expect(button("Cerrar sesión")).toBeDefined();
  });

  it("labels the annual saving from the prices", async () => {
    await mount();
    expect(host.querySelector(".picker-saving")?.textContent).toBe("2 meses gratis");
    expect(annualSaving(parseOffers([{ code: "A", monthlyPrice: 10000, annualPrice: 100000 }, { code: "B", monthlyPrice: 10000, annualPrice: 110000 }]))).toBe("Ahorra hasta 16 %");
    expect(annualSaving(parseOffers([{ code: "A", monthlyPrice: 10000, annualPrice: 110000 }]))).toBe("1 mes gratis");
    expect(annualSaving(parseOffers([{ code: "A", monthlyPrice: 10000, annualPrice: 120000 }]))).toBeNull();
    const monthlyOnly = fakeApi({ offers: vi.fn(async () => OFFERS.map((o) => ({ ...o, annualPrice: null }))) });
    await mount({ api: monthlyOnly });
    expect(host.querySelector(".picker-period")).toBeNull();
  });

  it("shows an offer's description under its name", async () => {
    const api = fakeApi({ offers: vi.fn(async () => OFFERS.map((o) => (o.code === "PRO" ? { ...o, description: "Para quien comparte cada semana." } : o))) });
    await mount({ api });
    expect(host.querySelector('.offer[aria-label="Pro"] .offer-description')?.textContent).toBe("Para quien comparte cada semana.");
    expect([...host.querySelectorAll(".offer-description")].filter((d) => d.textContent)).toHaveLength(1);
  });

  it("contracts an offer in the payment window, closes it once the plan is active and enters", async () => {
    const paidPro = plan({ offer: { code: "PRO", name: "Pro" } });
    const answers = [NONE, NONE, paidPro];
    const api = fakeApi({ plan: vi.fn(async () => answers.shift() ?? paidPro) });
    const { onPlan, open, openCheckout, payment } = await mount({ api });
    await click("Contratar Pro");
    await flush();
    expect(api.checkoutSession).toHaveBeenCalledWith("PRO", "MONTHLY", undefined);
    expect(openCheckout).toHaveBeenCalledWith("https://trama.example.com/pagar.html#s=cs_4f9a8b7c6d", "Contratar Pro", expect.any(Function));
    expect(open).not.toHaveBeenCalled();
    expect(onPlan).toHaveBeenCalledWith(paidPro);
    expect(payment.close).toHaveBeenCalled();
    expect(api.plan).toHaveBeenCalledTimes(3);
  });

  it("keeps checking after the person closes the payment window", async () => {
    const paidStarter = plan();
    const api = fakeApi({ plan: vi.fn().mockResolvedValueOnce(NONE).mockResolvedValue(paidStarter) });
    let advance = () => {};
    const { onPlan, payment } = await mount({ api, wait: () => new Promise<void>((resolve) => { advance = resolve; }) });
    await click("Contratar Starter");
    expect(host.textContent).toContain("Completa el pago en la ventana que se abrió");
    await act(async () => payment.closedByPerson());
    await flush();
    expect(onPlan).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Trama sigue comprobando el pago.");
    await act(async () => advance());
    expect(onPlan).toHaveBeenCalledWith(paidStarter);
  });

  it("enters when the window is closed after a payment the checks have not seen yet", async () => {
    const paidStarter = plan();
    const api = fakeApi({ plan: vi.fn(async () => paidStarter) });
    const { onPlan, payment } = await mount({ api, wait: () => new Promise<void>(() => {}) });
    await click("Contratar Starter");
    await act(async () => payment.closedByPerson());
    await flush();
    expect(onPlan).toHaveBeenCalledWith(paidStarter);
  });

  it("closes the payment window on Elegir otro plan", async () => {
    const { payment } = await mount({ wait: () => new Promise<void>(() => {}) });
    await click("Contratar Starter");
    await click("Elegir otro plan");
    expect(payment.close).toHaveBeenCalled();
    expect(button("Contratar Starter")).toBeDefined();
  });

  it("discards the checkout session if the picker closes while creating it", async () => {
    let finish = () => {};
    const api = fakeApi({ checkoutSession: async () => new Promise((resolve) => {
      finish = () => resolve({ id: "cs_4f9a8b7c6d", expiresAt: "2026-12-01T12:15:00Z" });
    }) });
    const { openCheckout } = await mount({ api });
    await click("Contratar Starter");
    await act(async () => root.render(null));
    await act(async () => finish());
    expect(openCheckout).not.toHaveBeenCalled();
  });

  it("offers a direct link in the browser", async () => {
    await mount({ openCheckout: undefined, wait: () => new Promise<void>(() => {}) });
    await click("Contratar Starter");
    const link = host.querySelector<HTMLAnchorElement>("a[target=_blank]");
    expect(link?.href).toBe("https://trama.example.com/pagar.html#s=cs_4f9a8b7c6d");
    expect(link?.relList.contains("noopener")).toBe(true);
  });

  it("shows a refused checkout session like any billing error and opens no window", async () => {
    const api = fakeApi({ checkoutSession: vi.fn(async () => { throw new BillingError(503, "card_checkout_unavailable", "Por ahora no se pueden contratar planes desde Trama. Inténtalo más tarde."); }) });
    const { openCheckout } = await mount({ api });
    await click("Contratar Pro");
    expect(host.querySelector("[role=alert]")?.textContent).toBe("Por ahora no se pueden contratar planes desde Trama. Inténtalo más tarde.");
    expect(openCheckout).not.toHaveBeenCalled();
  });

  it("says when the payment is not seen yet on Ya pagué", async () => {
    let release = () => {};
    const api = fakeApi();
    await mount({ api, wait: () => new Promise<void>((r) => (release = r)) });
    await click("Contratar Starter");
    await click("Ya pagué");
    expect(host.textContent).toContain("Aún no vemos el pago");
    release();
    expect(CHECK_EVERY).toBe(4000);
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
    expect(api.checkoutSession).toHaveBeenCalledWith("PRO", "MONTHLY", "BETA");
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

  it("names the organization as plain text when there is only one", async () => {
    await mount();
    expect(host.querySelector(".picker-org")?.textContent).toBe("Organización: Planta Norte");
    expect(host.querySelector(".picker-org-trigger")).toBeNull();
  });

  it("switches the organization from the selector, marking the ones the person owns", async () => {
    const api = fakeApi({ owned: vi.fn(async () => ["planta-norte", "taller"]) });
    const { onSwitch } = await mount({ api, organizations: ORGS });
    expect(host.querySelector(".picker-org-trigger")?.textContent).toBe("Planta Norte");
    await act(async () => host.querySelector<HTMLButtonElement>(".picker-org-trigger")!.click());
    const rows = [...host.querySelectorAll('[role="menuitemradio"]')].map((r) => [r.querySelector(".menu-label")?.textContent, r.getAttribute("aria-checked"), r.querySelector(".menu-aside")?.textContent ?? null]);
    expect(rows).toEqual([["Planta Norte", "true", "Tuya"], ["Planta Sur", "false", null], ["Taller", "false", "Tuya"]]);
    await act(async () => host.querySelector<HTMLButtonElement>('[role="menuitemradio"][title="Planta Sur"]')!.click());
    expect(onSwitch).toHaveBeenCalledWith("planta-sur");
    expect(host.querySelector('[role="menu"]')).toBeNull();
    expect(member()).toBeNull();
  });

  it("never switches the organization on its own", async () => {
    const { onSwitch } = await mount({ api: fakeApi({ owned: vi.fn(async () => ["taller"]) }), organizations: ORGS });
    expect(onSwitch).not.toHaveBeenCalled();
  });

  it("says the trial ended and offers no trial when it was used at entry", async () => {
    await mount({ trialEnd: "ended" });
    expect(host.querySelector(".picker-trial-ended")?.textContent).toBe(TRIAL_ENDED);
    expect(button("Probar 14 días")).toBeUndefined();
    await mount({ trialEnd: "unavailable" });
    expect(host.querySelector(".picker-trial-ended")).toBeNull();
    expect(button("Probar 14 días")).toBeUndefined();
    await mount();
    expect(button("Probar 14 días")).toBeDefined();
  });

  it("keeps the picker while another organization is read, with the selector and purchases on hold", async () => {
    const { api } = await mount({ organizations: ORGS, switching: true });
    expect(host.querySelector<HTMLButtonElement>(".picker-org-trigger")?.disabled).toBe(true);
    expect(host.querySelector(".picker-org-trigger .dot.busy")).not.toBeNull();
    expect(button("Contratar Pro")?.disabled).toBe(true);
    await click("Contratar Pro");
    expect(api.checkoutSession).not.toHaveBeenCalled();
  });

  it("opens the payment window only from a contract button", async () => {
    const { open, openCheckout, api } = await mount({ organizations: ORGS });
    await flush();
    expect(open).not.toHaveBeenCalled();
    expect(openCheckout).not.toHaveBeenCalled();
    expect(api.checkoutSession).not.toHaveBeenCalled();
  });

  it("tells a member who owns nothing to ask the owner, and offers no purchase", async () => {
    await mount({ api: fakeApi({ owned: vi.fn(async () => []) }), organizations: ORGS });
    expect(cards()).toHaveLength(3);
    expect([...host.querySelectorAll("button")].some((b) => b.textContent?.startsWith("Contratar"))).toBe(false);
    expect(host.querySelector(".picker-promo")).toBeNull();
    expect(member()).toBe("Solo el dueño de Planta Norte puede contratar su plan. Pídeselo a esa persona.");
    expect(host.querySelector(".picker-context .picker-member")).not.toBeNull();
  });

  it("offers a member the way to an organization they own", async () => {
    const api = fakeApi({ owned: vi.fn(async () => ["taller"]) });
    const { onSwitch } = await mount({ api, organizations: ORGS, current: plan(), onClose: () => {}, onSignOut: undefined });
    expect(member()).toBe("Solo el dueño de Planta Norte puede contratar su plan. Pídeselo o cambia a Taller, que es tuya.");
    await click("cambia a Taller");
    expect(onSwitch).toHaveBeenCalledWith("taller");
  });

  it("never shows the member note to an owner, nor while ownership is unknown", async () => {
    await mount({ organizations: ORGS });
    expect(member()).toBeNull();
    await mount({ api: fakeApi({ owned: vi.fn(async () => null) }), organizations: ORGS });
    expect(member()).toBeNull();
    expect(button("Contratar Pro")).toBeDefined();
  });

  it("turns a refusal for not being the owner into the member note", async () => {
    const api = fakeApi({ owned: vi.fn(async () => null), checkoutSession: vi.fn(async () => { throw new BillingError(403, null, "x"); }) });
    await mount({ api });
    await click("Contratar Pro");
    expect(member()).toContain("Solo el dueño de Planta Norte");
    expect(host.querySelector("[role=alert]")).toBeNull();
  });

  it("explains billing_unavailable in plain words and links Enterprise to the quote form", async () => {
    const api = fakeApi({ checkoutSession: vi.fn(async () => { throw new BillingError(503, "billing_unavailable", "Por ahora no se pueden contratar planes desde Trama. Inténtalo más tarde."); }) });
    const { open } = await mount({ api });
    await click("Contratar Equipo");
    expect(host.querySelector("[role=alert]")?.textContent).toBe("Por ahora no se pueden contratar planes desde Trama. Inténtalo más tarde.");
    expect(host.querySelector(".picker-enterprise")?.textContent).toContain("Enterprise");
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

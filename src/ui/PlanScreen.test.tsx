// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseOffers, parsePlan, type Plan, type PlanApi, type Subscription } from "../platform/plan";
import { ChoosePlan, ON_THE_SITE, TRIAL_ENDED, type ChoosePlanProps } from "./ChoosePlan";
import { PlanScreen, type PlanScreenProps } from "./PlanScreen";
import { annualSaving, nextCharge, statusText, trialText } from "./planText";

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
const SUBSCRIPTION: Subscription = { status: "ACTIVE", offer: { code: "STARTER", name: "Starter" }, period: "MONTHLY", amount: 450, listAmount: 9990, validUntil: "2027-01-01T12:00:00Z", introPrice: 450, introUntil: "2027-03-01T12:00:00Z", scheduledChange: null };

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
    change: vi.fn(async () => SUBSCRIPTION),
    keepPlan: vi.fn(async () => SUBSCRIPTION),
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

describe("Tu plan", () => {
  const usage = async () => ({ boards: 2, sharedBoards: 1 });
  async function mount(props: Partial<PlanScreenProps>) {
    const open = vi.fn();
    await act(async () => root.render(<PlanScreen plan={plan()} stale={false} organization="norte" usage={usage} api={fakeApi()} open={open} site="https://trama.example.com" {...props} />));
    await flush();
    return { open };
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
    expect(button("Administrar plan")).toBeDefined();
    expect(button("Cancelar suscripción")).toBeUndefined();
    expect(host.querySelector(".tier-table")).toBeNull();
  });

  it("shows an intro price as the first charge, then the subscription's list price", async () => {
    await mount({ plan: plan({ introPrice: 450, introUntil: "2027-03-01T12:00:00Z" }) });
    expect(host.textContent).toContain("Primer cobro: $450. Desde el 1 de marzo de 2027: $9.990 /mes");
  });

  it("says the plan's price follows the first charge when the list price is unknown", async () => {
    await mount({ plan: plan({ introPrice: 450, introUntil: "2027-03-01T12:00:00Z" }), api: null });
    expect(host.textContent).toContain("Primer cobro: $450. Desde el 1 de marzo de 2027 pagas el precio del plan.");
  });

  it("opens the organization's account page on the site from Administrar plan", async () => {
    const { open } = await mount({});
    await click("Administrar plan");
    expect(open).toHaveBeenCalledWith("https://trama.example.com/account.html?org=norte");
  });

  it("offers Elegir plan during a trial", async () => {
    const { open } = await mount({ plan: plan({ status: "TRIAL", source: "TRIAL" }) });
    await click("Elegir plan");
    expect(open).toHaveBeenCalledWith("https://trama.example.com/account.html?org=norte");
  });

  it("explains when the build has no site to manage the plan", async () => {
    const { open } = await mount({ site: null });
    await click("Administrar plan");
    expect(open).not.toHaveBeenCalled();
    expect(host.querySelector("[role=alert]")?.textContent).toBe("Por ahora no se pueden contratar planes desde Trama. Inténtalo más tarde.");
  });

  it("hides Administrar plan from a member", async () => {
    const api = fakeApi({ owner: vi.fn(async () => false) });
    await mount({ api });
    expect(button("Administrar plan")).toBeUndefined();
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

  it("labels the annual saving from the prices", () => {
    expect(annualSaving(OFFERS)).toBe("2 meses gratis");
    expect(annualSaving(parseOffers([{ code: "A", monthlyPrice: 10000, annualPrice: 100000 }, { code: "B", monthlyPrice: 10000, annualPrice: 110000 }]))).toBe("Ahorra hasta 16 %");
    expect(annualSaving(parseOffers([{ code: "A", monthlyPrice: 10000, annualPrice: 110000 }]))).toBe("1 mes gratis");
    expect(annualSaving(parseOffers([{ code: "A", monthlyPrice: 10000, annualPrice: 120000 }]))).toBeNull();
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
  const ORGS = [{ slug: "planta-norte", name: "Planta Norte" }, { slug: "planta-sur", name: "Planta Sur" }, { slug: "taller", name: "Taller" }];
  async function mount(props: Partial<ChoosePlanProps> = {}) {
    const onPlan = vi.fn();
    const open = vi.fn();
    const onSwitch = vi.fn();
    const api = props.api ?? fakeApi();
    await act(async () => root.render(<ChoosePlan api={api} organizations={ORGS.slice(0, 1)} active="planta-norte" onSwitch={onSwitch} onPlan={onPlan} onSignOut={() => {}} open={open} site="https://trama.example.com" {...props} />));
    await flush();
    return { onPlan, open, onSwitch, api };
  }
  const member = () => host.querySelector(".picker-member")?.textContent ?? null;
  const focus = async () => {
    await act(async () => window.dispatchEvent(new Event("focus")));
    await flush();
  };

  it("sends an owner to the account page on the site, with no plans or payment in the app", async () => {
    const { open } = await mount();
    expect(host.textContent).toContain(ON_THE_SITE);
    expect(host.querySelector(".offer, .picker-promo, .tier-table")).toBeNull();
    await click("Elegir plan");
    expect(open).toHaveBeenCalledWith("https://trama.example.com/account.html?org=planta-norte");
  });

  it("enters once the plan read after the window regains focus is in force", async () => {
    const api = fakeApi({ plan: vi.fn(async () => NONE) });
    const { onPlan } = await mount({ api });
    await focus();
    expect(api.plan).toHaveBeenCalledOnce();
    expect(onPlan).not.toHaveBeenCalled();
    const active = plan({ offer: { code: "PRO", name: "Pro" } });
    vi.mocked(api.plan).mockResolvedValue(active);
    await focus();
    expect(onPlan).toHaveBeenCalledWith(active);
  });

  it("stops checking the plan once closed", async () => {
    const { api } = await mount();
    act(() => root.unmount());
    root = createRoot(host);
    await focus();
    expect(api.plan).not.toHaveBeenCalled();
  });

  it("names the organization as plain text when there is only one", async () => {
    await mount({ onSwitch: undefined });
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
    expect(member()).toBeNull();
  });

  it("holds the selector and the button while another organization is read", async () => {
    await mount({ organizations: ORGS, switching: true });
    expect(host.querySelector<HTMLButtonElement>(".picker-org-trigger")?.disabled).toBe(true);
    expect(button("Elegir plan")?.disabled).toBe(true);
  });

  it("says the trial ended when it was used at entry", async () => {
    await mount({ trialEnd: "ended" });
    expect(host.querySelector(".picker-trial-ended")?.textContent).toBe(TRIAL_ENDED);
    await mount({ trialEnd: "unavailable" });
    expect(host.querySelector(".picker-trial-ended")).toBeNull();
  });

  it("tells a member who owns nothing to ask the owner, and offers no plan", async () => {
    await mount({ api: fakeApi({ owned: vi.fn(async () => []) }), organizations: ORGS });
    expect(member()).toBe("Solo el dueño de Planta Norte puede contratar su plan. Pídeselo a esa persona.");
    expect(button("Elegir plan")).toBeUndefined();
  });

  it("offers a member the way to an organization they own", async () => {
    const { onSwitch } = await mount({ api: fakeApi({ owned: vi.fn(async () => ["taller"]) }), organizations: ORGS });
    expect(member()).toBe("Solo el dueño de Planta Norte puede contratar su plan. Pídeselo o cambia a Taller, que es tuya.");
    await click("cambia a Taller");
    expect(onSwitch).toHaveBeenCalledWith("taller");
  });

  it("keeps the button while ownership is unknown", async () => {
    await mount({ api: fakeApi({ owned: vi.fn(async () => null) }) });
    expect(member()).toBeNull();
    expect(button("Elegir plan")).toBeDefined();
  });

  it("explains billing_unavailable in plain words when the build has no site", async () => {
    const { open } = await mount({ site: null });
    await click("Elegir plan");
    expect(open).not.toHaveBeenCalled();
    expect(host.querySelector("[role=alert]")?.textContent).toBe("Por ahora no se pueden contratar planes desde Trama. Inténtalo más tarde.");
  });
});

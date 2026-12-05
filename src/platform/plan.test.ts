import { describe, expect, it } from "vitest";
import type { PlatformClient } from "./client";
import { BillingError, clp, hasAccess, parseOffers, parsePlan, planApi, planName, readPlan } from "./plan";

const PRO = {
  product: "trama", status: "ACTIVE", offer: { code: "PRO", name: "Pro" },
  limits: { members: 1, sharedBoards: 20, invitedReaders: 50, minRefreshSeconds: 10 },
  features: { platformConnection: true, teams: false, earlyAccess: false, saml: false, emailSupport: true, prioritySupport: false, invoice: false },
  validUntil: "2027-01-01T12:00:00Z", trialEndsAt: null, introUntil: "2027-03-01T12:00:00Z", introPrice: 450, source: "SUBSCRIPTION",
};

const OFFERS = [
  { code: "TEAM", name: "Equipo", currency: "CLP", monthlyPrice: 59990, annualPrice: 599900, limits: { members: 5, sharedBoards: null, invitedReaders: null, minRefreshSeconds: 10 }, features: { teams: true }, sortOrder: 30, visible: true, purchasable: true },
  { code: "STARTER", name: "Starter", currency: "CLP", monthlyPrice: 9990, annualPrice: 99900, limits: { members: 1, sharedBoards: 3, invitedReaders: 10, minRefreshSeconds: 60 }, features: {}, sortOrder: 10, visible: true, purchasable: true, description: " Para empezar solo. " },
  { code: "ENTERPRISE", name: "Enterprise", currency: "CLP", monthlyPrice: null, annualPrice: null, limits: {}, features: { saml: true }, sortOrder: 40, visible: true, purchasable: false },
];

type Answer = { status: number; body: unknown };

function fakeClient(answers: Record<string, Answer | (() => never)>) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const client: PlatformClient = {
    base: "https://api.example.com",
    async send(method, path, body) {
      calls.push({ method, path, body });
      const a = answers[`${method} ${path}`];
      if (!a) return new Response(JSON.stringify({ error: "nope" }), { status: 404 });
      if (typeof a === "function") return a();
      return new Response(JSON.stringify(a.body), { status: a.status });
    },
  };
  return { client, calls };
}

const ORG = "/api/v1/orgs/norte/products/trama";

describe("plan model", () => {
  it("reads the plan in force with its offer, limits, features and dates", () => {
    const plan = parsePlan(PRO)!;
    expect(plan).toMatchObject({ status: "ACTIVE", offer: { code: "PRO", name: "Pro" }, introPrice: 450, source: "SUBSCRIPTION" });
    expect(plan.limits).toEqual({ members: 1, sharedBoards: 20, invitedReaders: 50, minRefreshSeconds: 10 });
    expect(plan.features?.emailSupport).toBe(true);
    expect(planName(plan)).toBe("Pro");
  });

  it("drops offer, limits and features with NONE and refuses an answer without a status", () => {
    const none = parsePlan({ ...PRO, status: "NONE" })!;
    expect([none.offer, none.limits, none.features]).toEqual([null, null, null]);
    expect(planName(none)).toBeNull();
    expect(parsePlan({ tier: "FREE", limits: {} })).toBeNull();
    expect(parsePlan(null)).toBeNull();
  });

  it("gives access while the plan is in force and PAST_DUE or CANCELED until validUntil", () => {
    const now = new Date("2026-12-15T00:00:00Z");
    const at = (status: string, validUntil: string | null) => hasAccess(parsePlan({ ...PRO, status, validUntil })!, now);
    expect(at("ACTIVE", null)).toBe(true);
    expect(at("TRIAL", "2026-12-20T00:00:00Z")).toBe(true);
    expect(at("NONE", null)).toBe(false);
    expect(at("PAST_DUE", "2026-12-20T00:00:00Z")).toBe(true);
    expect(at("CANCELED", "2026-12-20T00:00:00Z")).toBe(true);
    expect(at("CANCELED", "2026-12-01T00:00:00Z")).toBe(false);
    expect(at("PAST_DUE", null)).toBe(false);
    expect(at("CANCELED", "2026-13-15T00:00:00Z")).toBe(false);
  });

  it("orders the offers for display", () => {
    const offers = parseOffers(OFFERS);
    expect(offers.map((o) => o.code)).toEqual(["STARTER", "TEAM", "ENTERPRISE"]);
    expect(offers[1].limits.sharedBoards).toBeNull();
    expect(offers[2]).toMatchObject({ monthlyPrice: null, purchasable: false, description: null });
    expect(offers[0].description).toBe("Para empezar solo.");
    expect(parseOffers({})).toEqual([]);
  });

  it("formats pesos with dots", () => {
    expect([clp(450), clp(9990), clp(19990), clp(199900), clp(1_234_567), clp(0)]).toEqual(["$450", "$9.990", "$19.990", "$199.900", "$1.234.567", "$0"]);
  });
});

describe("plan api", () => {
  it("reads the plan, and null when the platform fails", async () => {
    expect(await readPlan(fakeClient({ [`GET ${ORG}/plan`]: { status: 200, body: PRO } }).client, "norte")).toMatchObject({ status: "ACTIVE" });
    expect(await readPlan(fakeClient({}).client, "norte")).toBeNull();
    expect(await readPlan(fakeClient({ [`GET ${ORG}/plan`]: () => { throw new TypeError("offline"); } }).client, "norte")).toBeNull();
  });

  it("creates a checkout session and accepts only a plain session id", async () => {
    const { client, calls } = fakeClient({ [`POST ${ORG}/checkout-sessions`]: { status: 201, body: { id: "cs_4f9a8b7c6d", expiresAt: "2026-12-05T12:15:00Z" } } });
    expect(await planApi(client, "norte").checkoutSession("PRO", "MONTHLY", "BETA")).toEqual({ id: "cs_4f9a8b7c6d", expiresAt: "2026-12-05T12:15:00Z" });
    expect(calls[0].body).toEqual({ offer: "PRO", period: "MONTHLY", promoCode: "BETA" });
    const odd = fakeClient({ [`POST ${ORG}/checkout-sessions`]: { status: 201, body: { id: "../x#y" } } });
    await expect(planApi(odd.client, "norte").checkoutSession("PRO", "ANNUAL")).rejects.toBeInstanceOf(BillingError);
    expect(odd.calls[0].body).toEqual({ offer: "PRO", period: "ANNUAL" });
  });

  it("turns the platform's codes into Spanish messages", async () => {
    const refused = (status: number, code?: string) => fakeClient({ [`POST ${ORG}/checkout-sessions`]: { status, body: code ? { error: "x", code } : {} } }).client;
    const fail = (status: number, code?: string) => planApi(refused(status, code), "norte").checkoutSession("PRO", "MONTHLY").then(() => { throw new Error("resolved"); }, (e: BillingError) => e);
    expect((await fail(503, "card_checkout_unavailable")).message).toBe("Por ahora no se pueden contratar planes desde Trama. Inténtalo más tarde.");
    expect(await fail(503, "billing_unavailable")).toMatchObject({ code: "billing_unavailable", message: "Por ahora no se pueden contratar planes desde Trama. Inténtalo más tarde." });
    expect((await fail(409, "subscription_exists")).message).toMatch(/Cancélala/);
    expect((await fail(403)).message).toMatch(/Solo el dueño/);
    expect((await fail(500)).message).toMatch(/Revisa tu conexión/);
  });

  it("starts the trial and checks a promo code", async () => {
    const { client } = fakeClient({
      [`POST ${ORG}/trial`]: { status: 201, body: { ...PRO, status: "TRIAL", trialEndsAt: "2026-12-15T00:00:00Z", source: "TRIAL" } },
      [`POST ${ORG}/promo-codes/check`]: { status: 200, body: { code: "BETA", offers: ["STARTER", "PRO"], introPrice: 450, introMonths: 3 } },
    });
    const api = planApi(client, "norte");
    expect((await api.trial()).status).toBe("TRIAL");
    expect(await api.checkPromo("beta")).toEqual({ code: "BETA", offers: ["STARTER", "PRO"], introPrice: 450, introMonths: 3 });
    const used = fakeClient({ [`POST ${ORG}/trial`]: { status: 409, body: { error: "x", code: "trial_used" } } });
    await expect(planApi(used.client, "norte").trial()).rejects.toMatchObject({ code: "trial_used" });
  });

  it("knows the owner from the organisation's role", async () => {
    const scopes = (role: string) => fakeClient({ "GET /api/v1/me/scopes": { status: 200, body: [{ slug: "sur", role: "OWNER" }, { slug: "norte", role }] } }).client;
    expect(await planApi(scopes("OWNER"), "norte").owner()).toBe(true);
    expect(await planApi(scopes("MEMBER"), "norte").owner()).toBe(false);
    expect(await planApi(fakeClient({}).client, "norte").owner()).toBeNull();
    expect(await planApi(scopes("member"), "norte").owned()).toEqual(["sur"]);
    expect(await planApi(fakeClient({}).client, "norte").owned()).toBeNull();
  });

  it("reads no subscription as null and cancels it", async () => {
    const { client } = fakeClient({
      [`GET ${ORG}/subscription`]: { status: 200, body: { status: "ACTIVE", offer: { code: "PRO", name: "Pro" }, period: "MONTHLY", amount: 450, listAmount: 19990, validUntil: "2027-01-01T00:00:00Z" } },
      [`POST ${ORG}/subscription/cancel`]: { status: 200, body: { status: "CANCELED", offer: { code: "PRO", name: "Pro" }, period: "MONTHLY", validUntil: "2027-01-01T00:00:00Z" } },
    });
    const api = planApi(client, "norte");
    expect(await api.subscription()).toMatchObject({ status: "ACTIVE", amount: 450, listAmount: 19990 });
    expect((await api.cancel())?.status).toBe("CANCELED");
    expect(await planApi(fakeClient({}).client, "norte").subscription()).toBeNull();
  });

  it("reads a scheduled change and drops one without an offer, amount or valid date", async () => {
    const base = { status: "ACTIVE", offer: { code: "PRO", name: "Pro" }, period: "MONTHLY", amount: 19990, listAmount: 19990, validUntil: "2027-01-05T12:00:00Z" };
    const read = async (scheduledChange: unknown) => planApi(fakeClient({ [`GET ${ORG}/subscription`]: { status: 200, body: { ...base, scheduledChange } } }).client, "norte").subscription();
    const change = { offer: { code: "STARTER", name: "Starter" }, amount: 9990, effectiveAt: "2027-01-05T12:00:00Z" };
    expect((await read(change))?.scheduledChange).toEqual(change);
    expect((await read({ ...change, offer: { code: "STARTER" } }))?.scheduledChange?.offer).toEqual({ code: "STARTER", name: "STARTER" });
    expect((await read(null))?.scheduledChange).toBeNull();
    expect((await read({ ...change, offer: null }))?.scheduledChange).toBeNull();
    expect((await read({ ...change, amount: "9990" }))?.scheduledChange).toBeNull();
    expect((await read({ ...change, effectiveAt: "mañana" }))?.scheduledChange).toBeNull();
    expect((await read(undefined))?.scheduledChange).toBeNull();
  });

  it("schedules a lower plan and keeps the current one", async () => {
    const view = { status: "ACTIVE", offer: { code: "PRO", name: "Pro" }, period: "MONTHLY", amount: 19990, listAmount: 19990, validUntil: "2027-01-05T12:00:00Z" };
    const scheduled = { offer: { code: "STARTER", name: "Starter" }, amount: 9990, effectiveAt: "2027-01-05T12:00:00Z" };
    const { client, calls } = fakeClient({
      [`POST ${ORG}/subscription/change`]: { status: 200, body: { ...view, scheduledChange: scheduled } },
      [`POST ${ORG}/subscription/change/cancel`]: { status: 200, body: { ...view, scheduledChange: null } },
    });
    const api = planApi(client, "norte");
    expect((await api.change("STARTER"))?.scheduledChange).toEqual(scheduled);
    expect(calls[0]).toEqual({ method: "POST", path: `${ORG}/subscription/change`, body: { offer: "STARTER" } });
    expect((await api.keepPlan())?.scheduledChange).toBeNull();
    expect(calls[1]).toEqual({ method: "POST", path: `${ORG}/subscription/change/cancel`, body: undefined });
  });

  it("explains the refusals of a change of plan", async () => {
    const refuse = (code: string, status: number) => planApi(fakeClient({ [`POST ${ORG}/subscription/change`]: { status, body: { error: "x", code } } }).client, "norte").change("STARTER").then(() => { throw new Error("resolved"); }, (e: BillingError) => e);
    expect(await refuse("change_requires_payment", 409)).toMatchObject({ status: 409, code: "change_requires_payment", message: "Ese plan cuesta más que el tuyo: el cambio se paga ahora." });
    expect((await refuse("change_not_upgrade", 409)).message).toBe("Ese plan cuesta menos que el tuyo: el cambio se hace en tu próximo cobro.");
    expect((await refuse("period_change_unsupported", 422)).message).toBe("Un plan anual no puede pasar a pago mensual.");
    expect((await refuse("subscription_not_active", 409)).message).toBe("Tu suscripción no está activa, así que no puedes cambiar de plan.");
    expect((await refuse("session_outdated", 409)).message).toBe("Tu suscripción cambió mientras pagabas. Elige el plan otra vez en tu cuenta.");
  });
});

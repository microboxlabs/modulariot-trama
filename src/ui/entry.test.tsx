// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlatformClient } from "../platform/client";
import { lastPlan, rememberPlan } from "../platform/limits";
import { parsePlan, type Plan } from "../platform/plan";
import type { KeyValue } from "../sharing/organizations";
import { lastOrganization, rememberOrganization } from "../sharing/organizations";
import { entryOf, gateOf, type EntryFacts } from "./access";
import { MAX_PLAN_READS, prepareEntry, useEntry } from "./entry";
import { EntryScreen, PREPARING, Preparing } from "./EntryScreens";
import { TRIAL_ENDED } from "./ChoosePlan";

const NOW = new Date("2026-12-01T12:00:00Z");
const ACTIVE = parsePlan({ status: "ACTIVE", offer: { code: "PRO", name: "Pro" }, limits: {}, features: {}, validUntil: "2027-01-01T00:00:00Z", source: "SUBSCRIPTION" })!;
const TRIAL = parsePlan({ status: "TRIAL", offer: { code: "PRO", name: "Pro" }, limits: {}, features: {}, validUntil: "2026-12-15T12:00:00Z", trialEndsAt: "2026-12-15T12:00:00Z", source: "TRIAL" })!;
const NONE = parsePlan({ status: "NONE" })!;
const LAPSED = parsePlan({ status: "PAST_DUE", offer: { code: "PRO", name: "Pro" }, limits: {}, features: {}, validUntil: "2026-11-20T00:00:00Z" })!;

const orgs = (...slugs: string[]) => slugs.map((slug) => ({ slug }));
const facts = (over: Partial<EntryFacts>): EntryFacts => ({ organizations: [], owned: [], lastUsed: null, hint: null, plans: new Map(), ...over });
const plans = (entries: Record<string, Plan | null>) => new Map(Object.entries(entries));

describe("entry decision", () => {
  it("asks to create an organization when the person has none", () => {
    expect(entryOf(facts({}), NOW)).toEqual({ organization: null, destination: "createOrganization" });
  });

  it("opens the organization last used when it has a plan or the person owns it", () => {
    const base = { organizations: orgs("norte", "sur", "taller"), plans: plans({ norte: ACTIVE, sur: NONE, taller: ACTIVE }) };
    expect(entryOf(facts({ ...base, lastUsed: "norte" }), NOW)).toEqual({ organization: "norte", destination: "app" });
    expect(entryOf(facts({ ...base, lastUsed: "sur", owned: ["sur"] }), NOW)).toEqual({ organization: "sur", destination: "choosePlan" });
  });

  it("skips a last used organization without plan that is not the person's, or one they left", () => {
    const base = { organizations: orgs("norte", "sur"), plans: plans({ norte: ACTIVE, sur: NONE }) };
    expect(entryOf(facts({ ...base, lastUsed: "sur" }), NOW).organization).toBe("norte");
    expect(entryOf(facts({ ...base, lastUsed: "gone" }), NOW).organization).toBe("norte");
  });

  it("follows the sign-in's organization only on the same terms as the last used one", () => {
    const base = { organizations: orgs("demo", "norte", "taller"), owned: ["taller"], plans: plans({ demo: NONE, norte: ACTIVE, taller: NONE }) };
    expect(entryOf(facts({ ...base, hint: "demo" }), NOW)).toEqual({ organization: "norte", destination: "app" });
    expect(entryOf(facts({ ...base, hint: "taller" }), NOW)).toEqual({ organization: "taller", destination: "choosePlan" });
    expect(entryOf(facts({ ...base, hint: "norte", lastUsed: "taller" }), NOW).organization).toBe("taller");
  });

  it("prefers an organization with a plan, owned ones first", () => {
    const base = { organizations: orgs("a", "b", "c"), plans: plans({ a: ACTIVE, b: NONE, c: ACTIVE }) };
    expect(entryOf(facts({ ...base, owned: ["c"] }), NOW)).toEqual({ organization: "c", destination: "app" });
    expect(entryOf(facts({ ...base, owned: ["b"] }), NOW)).toEqual({ organization: "a", destination: "app" });
  });

  it("then one the person owns, to choose its plan", () => {
    const base = { organizations: orgs("demo", "taller"), owned: ["taller"], plans: plans({ demo: NONE, taller: NONE }) };
    expect(entryOf(facts({ ...base, hint: "demo" }), NOW)).toEqual({ organization: "taller", destination: "choosePlan" });
  });

  it("sends a member who owns nothing and has no plan anywhere to ask the owner", () => {
    const base = { organizations: orgs("a", "demo"), plans: plans({ a: NONE, demo: LAPSED }) };
    expect(entryOf(facts(base), NOW)).toEqual({ organization: "a", destination: "askOwner" });
    expect(entryOf(facts({ ...base, hint: "demo" }), NOW)).toEqual({ organization: "demo", destination: "askOwner" });
  });

  it("opens the app when the plan could not be read", () => {
    expect(entryOf(facts({ organizations: orgs("norte"), plans: plans({ norte: null }) }), NOW)).toEqual({ organization: "norte", destination: "app" });
  });

  it("keeps the window on the entry screens until the decision is the app", () => {
    expect(gateOf("signedIn", true, true, false, false, "preparing")).toBe("preparing");
    expect(gateOf("signedIn", true, true, false, false, { organization: "a", destination: "askOwner" })).toBe("askOwner");
    expect(gateOf("signedIn", true, true, false, true, { organization: "a", destination: "app" })).toBe("choosePlan");
    expect(gateOf("signedIn", true, true, false, false, { organization: "a", destination: "app" })).toBe("app");
    expect(gateOf("signedOut", true, true, false, false, "preparing")).toBe("signIn");
  });
});

type Answer = { status: number; body: unknown } | "offline";

function fakeClient(answers: Record<string, Answer>) {
  const calls: string[] = [];
  const client: PlatformClient = {
    base: "https://api.example.com",
    async send(method, path) {
      calls.push(`${method} ${path}`);
      const a = answers[`${method} ${path}`];
      if (a === "offline") throw new TypeError("offline");
      if (!a) return new Response(JSON.stringify({ error: "nope" }), { status: 404 });
      return new Response(JSON.stringify(a.body), { status: a.status });
    },
  };
  return { client, calls, count: (call: string) => calls.filter((c) => c === call).length };
}

const SCOPES = "GET /api/v1/me/scopes";
const planOf = (slug: string) => `GET /api/v1/orgs/${slug}/products/trama/plan`;
const trialOf = (slug: string) => `POST /api/v1/orgs/${slug}/products/trama/trial`;
const scopes = (...items: [string, string, string][]) => ({ status: 200, body: items.map(([slug, displayName, role]) => ({ organizationId: slug, slug, displayName, role })) });
const ok = (plan: Plan | object) => ({ status: 200, body: plan });
const refused = (code: string) => ({ status: 409, body: { error: code, code } });
const memory = (): KeyValue => {
  const m = new Map<string, string>();
  return { get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v) };
};

describe("preparing the entry", () => {
  it("reads organizations, roles and plans once, and remembers the plans", async () => {
    const storage = memory();
    const { client, calls } = fakeClient({ [SCOPES]: scopes(["demo", "Demo", "MEMBER"], ["mi-taller", "Mi taller", "OWNER"]), [planOf("demo")]: ok(NONE), [planOf("mi-taller")]: ok(ACTIVE) });
    const prepared = await prepareEntry(client, { lastUsed: null, hint: "demo", storage });
    expect(prepared).toEqual({ entry: { organization: "mi-taller", destination: "app" }, organizations: [{ slug: "demo", name: "Demo" }, { slug: "mi-taller", name: "Mi taller" }], owned: ["mi-taller"] });
    expect(lastPlan(storage, "mi-taller")?.status).toBe("ACTIVE");
    expect(calls.filter((c) => c === SCOPES)).toHaveLength(1);
  });

  it("starts the trial of an owned organization without a plan and opens the app", async () => {
    const storage = memory();
    const { client, count } = fakeClient({ [SCOPES]: scopes(["taller", "Taller", "OWNER"]), [planOf("taller")]: ok(NONE), [trialOf("taller")]: { status: 201, body: TRIAL } });
    const prepared = await prepareEntry(client, { lastUsed: null, hint: null, storage });
    expect(prepared?.entry).toEqual({ organization: "taller", destination: "app" });
    expect(count(trialOf("taller"))).toBe(1);
    expect(lastPlan(storage, "taller")?.status).toBe("TRIAL");
  });

  it.each([
    ["trial_used", { trial: "ended" }],
    ["trial_disabled", { trial: "unavailable" }],
    ["trial_not_eligible", { trial: "unavailable" }],
  ])("falls back to the plan picker when the trial is refused with %s", async (code, extra) => {
    const { client } = fakeClient({ [SCOPES]: scopes(["taller", "Taller", "OWNER"]), [planOf("taller")]: ok(NONE), [trialOf("taller")]: refused(code) });
    const prepared = await prepareEntry(client, { lastUsed: null, hint: null, storage: memory() });
    expect(prepared?.entry).toEqual({ organization: "taller", destination: "choosePlan", ...extra });
  });

  it("falls back to the plan picker, with the trial still offered, when the trial call fails", async () => {
    for (const answer of ["offline", { status: 500, body: {} }] as const) {
      const { client } = fakeClient({ [SCOPES]: scopes(["taller", "Taller", "OWNER"]), [planOf("taller")]: ok(NONE), [trialOf("taller")]: answer });
      const prepared = await prepareEntry(client, { lastUsed: null, hint: null, storage: memory() });
      expect(prepared?.entry).toEqual({ organization: "taller", destination: "choosePlan" });
    }
  });

  it("tries the trial at most once per entry", async () => {
    const { client, count } = fakeClient({ [SCOPES]: scopes(["taller", "Taller", "OWNER"]), [planOf("taller")]: ok(NONE), [trialOf("taller")]: refused("trial_disabled") });
    const tried = new Set<string>();
    await prepareEntry(client, { lastUsed: null, hint: null, storage: memory(), tried });
    const again = await prepareEntry(client, { lastUsed: null, hint: null, storage: memory(), tried });
    expect(count(trialOf("taller"))).toBe(1);
    expect(again?.entry).toEqual({ organization: "taller", destination: "choosePlan" });
  });

  it("never starts a trial for an organization the person does not own", async () => {
    const { client, calls } = fakeClient({ [SCOPES]: scopes(["demo", "Demo", "MEMBER"]), [planOf("demo")]: ok(NONE) });
    const prepared = await prepareEntry(client, { lastUsed: null, hint: null, storage: memory() });
    expect(prepared?.entry).toEqual({ organization: "demo", destination: "askOwner" });
    expect(calls.some((c) => c.startsWith("POST"))).toBe(false);
  });

  it("gives up the decision when the organizations cannot be read", async () => {
    const { client } = fakeClient({ [SCOPES]: "offline" });
    expect(await prepareEntry(client, { lastUsed: "norte", hint: null, storage: memory() })).toBeNull();
  });

  it("reads a limited number of plans, and always the chosen organization's", async () => {
    const many = Array.from({ length: MAX_PLAN_READS + 5 }, (_, i) => [`org-${String(i).padStart(2, "0")}`, `Org ${String(i).padStart(2, "0")}`, "MEMBER"] as [string, string, string]);
    const { client, count } = fakeClient({ [SCOPES]: scopes(...many), [planOf("org-24")]: ok(NONE) });
    const prepared = await prepareEntry(client, { lastUsed: null, hint: "org-24", storage: memory() });
    expect(prepared?.entry).toEqual({ organization: "org-24", destination: "askOwner" });
    expect(many.reduce((n, [slug]) => n + count(planOf(slug)), 0)).toBe(MAX_PLAN_READS);
  });
});

const OFFERS = { status: 200, body: [{ code: "PRO", name: "Pro", monthlyPrice: 19990, annualPrice: null, limits: {}, features: {}, sortOrder: 20, purchasable: true }] };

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
  vi.restoreAllMocks();
});

const flush = () => act(async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
});
const text = () => document.body.textContent ?? "";
const button = (label: string) => [...document.body.querySelectorAll("button")].find((b) => b.textContent === label) as HTMLButtonElement | undefined;
const click = async (label: string) => {
  const b = button(label);
  if (!b) throw new Error(`no button ${label}`);
  await act(async () => b.click());
  await flush();
};
const type = async (selector: string, value: string) => {
  const input = document.body.querySelector<HTMLInputElement>(selector)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

/** The window after sign-in, as App renders it: the entry screens, then the workspace. */
function Shell({ client, storage, hint = null, onSignOut = () => {}, seen = [] }: Readonly<{ client: PlatformClient; storage: KeyValue; hint?: string | null; onSignOut?: () => void; seen?: string[] }>) {
  const entry = useEntry({ client, account: "cuenta", hint, storage });
  const gate = gateOf("signedIn", true, true, true, false, entry.state);
  seen.push(gate);
  if (gate === "preparing") return <Preparing />;
  if (gate === "choosePlan" || gate === "askOwner" || gate === "createOrganization") return <EntryScreen gate={gate} entry={entry} client={client} onSignOut={onSignOut} />;
  return <p className="workspace">Pizarras de {entry.state && entry.state !== "preparing" ? entry.state.organization : ""}</p>;
}

describe("window after sign-in", () => {
  const mount = async (client: PlatformClient, storage = memory(), props: { hint?: string; onSignOut?: () => void; seen?: string[] } = {}) => {
    await act(async () => root.render(<Shell client={client} storage={storage} {...props} />));
  };

  it("shows only Preparando tu espacio until the decision, then the workspace of the chosen organization", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const { client } = fakeClient({ [SCOPES]: scopes(["demo", "Demo", "MEMBER"], ["mi-taller", "Mi taller", "OWNER"]), [planOf("demo")]: ok(NONE), [planOf("mi-taller")]: ok(ACTIVE) });
    const slow: PlatformClient = { base: client.base, send: async (m, p, b) => { await gate; return client.send(m, p, b); } };
    const storage = memory();
    const seen: string[] = [];
    await mount(slow, storage, { hint: "demo", seen });
    expect(text()).toBe(PREPARING);
    expect(host.querySelector(".workspace")).toBeNull();
    release();
    await flush();
    expect(host.querySelector(".workspace")?.textContent).toBe("Pizarras de mi-taller");
    expect(seen.slice(0, seen.indexOf("app"))).toEqual(seen.slice(0, seen.indexOf("app")).map(() => "preparing"));
    expect(lastOrganization(storage, "cuenta")).toBe("mi-taller");
  });

  it("enters at once on a cached plan in force, and decides on fresh data when the cache says no plan", async () => {
    const storage = memory();
    rememberOrganization(storage, "cuenta", "norte");
    rememberPlan(storage, "norte", ACTIVE);
    const { client, calls } = fakeClient({});
    await mount(client, storage);
    expect(host.querySelector(".workspace")?.textContent).toBe("Pizarras de norte");
    expect(calls).toEqual([]);

    act(() => root.unmount());
    root = createRoot(host);
    rememberPlan(storage, "norte", NONE);
    const fresh = fakeClient({ [SCOPES]: scopes(["norte", "Norte", "MEMBER"]), [planOf("norte")]: ok(NONE) });
    const seen: string[] = [];
    await mount(fresh.client, storage, { seen });
    await flush();
    expect(seen[0]).toBe("preparing");
    expect(seen).not.toContain("app");
    expect(text()).toContain("Norte no tiene un plan activo");
  });

  it("tells a member without a plan to ask the owner, offers to create an organization or sign out, and no plans", async () => {
    const onSignOut = vi.fn();
    const { client } = fakeClient({ [SCOPES]: scopes(["demo", "Demo", "MEMBER"]), [planOf("demo")]: ok(NONE) });
    await mount(client, memory(), { onSignOut });
    await flush();
    expect(host.querySelector("h1")?.textContent).toBe("Demo no tiene un plan activo");
    expect(button("Crear mi organización")).toBeDefined();
    expect(host.querySelector(".offer")).toBeNull();
    expect([...document.body.querySelectorAll("button")].some((b) => b.textContent?.startsWith("Contratar"))).toBe(false);
    await click("Cerrar sesión");
    expect(onSignOut).toHaveBeenCalledOnce();
  });

  it("creates the first organization, starts its trial and opens the workspace", async () => {
    const { client, count } = fakeClient({
      [SCOPES]: scopes(),
      "POST /api/v1/me/organizations": { status: 201, body: { organizationId: "1", slug: "mi-taller", displayName: "Mi taller", role: "OWNER" } },
      [trialOf("mi-taller")]: { status: 201, body: TRIAL },
    });
    await mount(client);
    await flush();
    expect(host.querySelector("h1")?.textContent).toBe("Crea tu organización");
    await type('input[name="name"]', "Mi taller");
    await act(async () => document.body.querySelector<HTMLFormElement>(".modal form, form")!.requestSubmit());
    await flush();
    expect(count(trialOf("mi-taller"))).toBe(1);
    expect(host.querySelector(".workspace")?.textContent).toBe("Pizarras de mi-taller");
  });

  it("from Crear mi organización, falls back to the plan picker of the new organization when its trial does not start", async () => {
    const { client } = fakeClient({
      [SCOPES]: scopes(["demo", "Demo", "MEMBER"]), [planOf("demo")]: ok(NONE),
      "POST /api/v1/me/organizations": { status: 201, body: { organizationId: "1", slug: "mi-taller", displayName: "Mi taller", role: "OWNER" } },
      [trialOf("mi-taller")]: refused("trial_disabled"),
      "GET /api/v1/products/trama/offers": OFFERS,
    });
    await mount(client);
    await flush();
    await click("Crear mi organización");
    await type('input[name="name"]', "Mi taller");
    await act(async () => document.body.querySelector<HTMLFormElement>("form")!.requestSubmit());
    await flush();
    expect(host.querySelector("h1")?.textContent).toBe("Elige tu plan");
    expect(text()).toContain("Mi taller");
    expect(button("Elegir plan")).toBeDefined();
  });

  it("says the trial ended on the plan picker of an owned organization", async () => {
    const { client } = fakeClient({ [SCOPES]: scopes(["taller", "Taller", "OWNER"]), [planOf("taller")]: ok(NONE), [trialOf("taller")]: refused("trial_used"), "GET /api/v1/products/trama/offers": OFFERS });
    await mount(client);
    await flush();
    expect(host.querySelector("h1")?.textContent).toBe("Elige tu plan");
    expect(text()).toContain(TRIAL_ENDED);
  });

  it("keeps the new account's entry when a previous account's organization finishes loading", async () => {
    const storage = memory();
    rememberOrganization(storage, "primera", "norte");
    rememberOrganization(storage, "segunda", "sur");
    rememberPlan(storage, "norte", ACTIVE);
    rememberPlan(storage, "sur", ACTIVE);
    let release = () => {};
    const old = fakeClient({ [planOf("taller")]: ok(ACTIVE) }).client;
    const delayed: PlatformClient = { base: old.base, send: async (method, path, body) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return old.send(method, path, body);
    } };
    function AccountEntry({ account }: Readonly<{ account: string }>) {
      const { state, switchTo } = useEntry({ client: delayed, storage, account, hint: null });
      return <button onClick={() => switchTo("taller")}>{state && state !== "preparing" && state.organization}</button>;
    }
    await act(async () => root.render(<AccountEntry account="primera" />));
    await click("norte");
    await act(async () => root.render(<AccountEntry account="segunda" />));
    await act(async () => release());
    expect(text()).toBe("sur");
  });

  it("never opens the account page on its own", async () => {
    const opened = vi.spyOn(window, "open").mockImplementation(() => null);
    const { client, calls } = fakeClient({ [SCOPES]: scopes(["taller", "Taller", "OWNER"]), [planOf("taller")]: ok(NONE), [trialOf("taller")]: refused("trial_disabled"), "GET /api/v1/products/trama/offers": OFFERS });
    await mount(client);
    await flush();
    expect(button("Elegir plan")).toBeDefined();
    expect(calls.some((c) => c.endsWith("/checkout-sessions") || c.endsWith("/offers"))).toBe(false);
    expect(opened).not.toHaveBeenCalled();
  });
});

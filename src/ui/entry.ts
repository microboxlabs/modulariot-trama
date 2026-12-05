// The decision after sign-in: which organisation opens and whether the app, the plan picker or another screen comes first.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Identity } from "../auth/handoff";
import type { PlatformClient } from "../platform/client";
import { lastPlan, rememberPlan } from "../platform/limits";
import { createOrganization, listScopes } from "../platform/organization";
import { BillingError, hasAccess, planApi, readPlan, type Plan } from "../platform/plan";
import type { Organization } from "../sharing/contract";
import { browserStorage, lastOrganization, rememberOrganization, type KeyValue } from "../sharing/organizations";
import { destinationOf, entryOf, type Entry, type TrialEnd } from "./access";

/** Plans read in parallel at entry; a person in more organisations than this is decided on the first ones. */
export const MAX_PLAN_READS = 20;

export const accountOf = (baseUrl: string | null | undefined, identity: Identity) => `${baseUrl ?? ""}|${identity.subject ?? identity.email ?? identity.name}`;

const TRIAL_END: Record<string, TrialEnd> = { trial_used: "ended", trial_disabled: "unavailable", trial_not_eligible: "unavailable" };

/** Starts the organisation's free trial, at most once per slug in `tried`. The plan it gives, or why there is none. */
export async function startTrial(client: PlatformClient, slug: string, tried: Set<string>, storage: KeyValue = browserStorage): Promise<{ plan: Plan } | { trial?: TrialEnd }> {
  if (tried.has(slug)) return {};
  tried.add(slug);
  try {
    const plan = await planApi(client, slug).trial();
    rememberPlan(storage, slug, plan);
    return { plan };
  } catch (e) {
    const end = e instanceof BillingError && e.code ? TRIAL_END[e.code] : undefined;
    return end ? { trial: end } : {};
  }
}

/** An owner without a plan enters on a trial; when the trial does not start, the plan picker. */
async function withTrial(client: PlatformClient, entry: Entry, tried: Set<string>, storage: KeyValue): Promise<Entry> {
  if (entry.destination !== "choosePlan" || !entry.organization) return entry;
  const started = await startTrial(client, entry.organization, tried, storage);
  if ("plan" in started) return { organization: entry.organization, destination: "app" };
  return started.trial ? { ...entry, trial: started.trial } : entry;
}

export interface Prepared {
  entry: Entry;
  organizations: Organization[];
  owned: string[];
}

/** Reads the organisations, the roles and their plans, and decides. Null when the organisations cannot be read. */
export async function prepareEntry(client: PlatformClient, facts: { lastUsed: string | null; hint: string | null; storage?: KeyValue; tried?: Set<string>; current?: () => boolean }): Promise<Prepared | null> {
  const { lastUsed, hint, storage = browserStorage, tried = new Set<string>(), current = () => true } = facts;
  let scopes: Awaited<ReturnType<typeof listScopes>>;
  try {
    scopes = await listScopes(client);
  } catch {
    return null;
  }
  if (!current()) return null;
  const { organizations, owned } = scopes;
  const listed = new Set(organizations.map((o) => o.slug));
  const plans = new Map<string, Plan | null>();
  const read = async (slug: string) => {
    const plan = await readPlan(client, slug);
    if (plan) rememberPlan(storage, slug, plan);
    plans.set(slug, plan);
  };
  const order = [...new Set([lastUsed, hint, ...owned, ...organizations.map((o) => o.slug)])].filter((s): s is string => !!s && listed.has(s));
  await Promise.all(order.slice(0, MAX_PLAN_READS).map(read));
  const entry = entryOf({ organizations, owned, lastUsed, hint, plans });
  const chosen = entry.organization;
  if (chosen && !plans.has(chosen)) {
    await read(chosen);
    entry.destination = destinationOf(plans.get(chosen) ?? null, owned.includes(chosen));
  }
  if (!current()) return null;
  return { entry: await withTrial(client, entry, tried, storage), organizations, owned };
}

interface EntryOptions {
  client: PlatformClient | null;
  /** Null while signed out, offline or in a build without the platform: no decision is made. */
  account: string | null;
  hint: string | null;
  storage?: KeyValue;
}

export interface EntryControl {
  state: Entry | "preparing" | null;
  organizations: Organization[];
  owned: string[];
  /** Reading the plan of the organisation picked in the plan picker. */
  switching: boolean;
  /** Created at entry; the workspace lists it before the server does. */
  created: Organization | null;
  switchTo: (slug: string) => void;
  choosePlan: (plan: Plan) => void;
  startCreating: () => void;
  stopCreating: () => void;
  create: (input: { slug: string; name: string }) => Promise<void>;
}

export function useEntry({ client, account, hint, storage = browserStorage }: EntryOptions): EntryControl {
  const key = client ? account : null;
  const first = (k: string | null): Entry | "preparing" | null => {
    if (!k) return null;
    const last = lastOrganization(storage, k);
    const cached = last ? lastPlan(storage, last) : null;
    return last && cached && hasAccess(cached) ? { organization: last, destination: "app" } : "preparing";
  };
  const [state, setState] = useState(() => first(key));
  const [decidedFor, setDecidedFor] = useState(key);
  const [organizations, setOrganizations] = useState<Organization[]>([]);
  const [owned, setOwned] = useState<string[]>([]);
  const [switching, setSwitching] = useState(false);
  const [created, setCreated] = useState<Organization | null>(null);
  const before = useRef<Entry | null>(null);
  const tried = useRef(new Set<string>());
  const operation = useRef(0);
  useLayoutEffect(() => () => { operation.current++; }, [key]);
  const clientRef = useRef(client);
  clientRef.current = client;
  if (key !== decidedFor) {
    setDecidedFor(key);
    tried.current = new Set();
    before.current = null;
    setOrganizations([]);
    setOwned([]);
    setCreated(null);
    setSwitching(false);
    setState(first(key));
  }

  useEffect(() => {
    const c = clientRef.current;
    if (!key || !c || state !== "preparing") return;
    let current = true;
    void prepareEntry(c, { lastUsed: lastOrganization(storage, key), hint, storage, tried: tried.current, current: () => current }).then((prepared) => {
      if (!current) return;
      if (!prepared) return setState({ organization: null, destination: "app" });
      setOrganizations(prepared.organizations);
      setOwned(prepared.owned);
      if (prepared.entry.organization) rememberOrganization(storage, key, prepared.entry.organization);
      setState(prepared.entry);
    });
    return () => {
      current = false;
    };
  }, [key, hint, storage, state]);

  const organization = state && state !== "preparing" ? state.organization : null;

  const switchTo = useCallback((slug: string) => {
    const c = clientRef.current;
    if (!key || !c) return;
    const id = ++operation.current;
    setSwitching(true);
    void readPlan(c, slug).then((plan) => {
      if (id !== operation.current) return;
      if (plan) rememberPlan(storage, slug, plan);
      rememberOrganization(storage, key, slug);
      setState({ organization: slug, destination: destinationOf(plan, true) === "app" ? "app" : "choosePlan" });
      setSwitching(false);
    });
  }, [key, storage]);

  const choosePlan = useCallback((plan: Plan) => {
    if (organization) rememberPlan(storage, organization, plan);
    setState({ organization, destination: "app" });
  }, [organization, storage]);

  const startCreating = useCallback(() => {
    if (state && state !== "preparing") before.current = state;
    setState({ organization, destination: "createOrganization" });
  }, [state, organization]);

  const stopCreating = useCallback(() => {
    if (before.current) setState(before.current);
  }, []);

  const create = useCallback(async (input: { slug: string; name: string }) => {
    const c = clientRef.current;
    if (!key || !c) return;
    const id = ++operation.current;
    const org = await createOrganization(c, input);
    if (id !== operation.current) return;
    rememberOrganization(storage, key, org.slug);
    setOrganizations((list) => [...list.filter((o) => o.slug !== org.slug), org]);
    setOwned((list) => [...list.filter((s) => s !== org.slug), org.slug]);
    setCreated(org);
    before.current = null;
    const entry = await withTrial(c, { organization: org.slug, destination: "choosePlan" }, tried.current, storage);
    if (id === operation.current) setState(entry);
  }, [key, storage]);

  return { state, organizations, owned, switching, created, switchTo, choosePlan, startCreating, stopCreating, create };
}

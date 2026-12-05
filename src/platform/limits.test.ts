import { describe, expect, it } from "vitest";
import type { KeyValue } from "../sharing/organizations";
import { lastPlan, planInForce, refreshFloor } from "./limits";
import { parsePlan } from "./plan";
import { geoTemplate, withRefreshFloor } from "./template";

const STARTER = parsePlan({ product: "trama", status: "ACTIVE", offer: { code: "STARTER", name: "Starter" }, limits: { members: 1, sharedBoards: 3, invitedReaders: 10, minRefreshSeconds: 60 }, features: {}, source: "SUBSCRIPTION" })!;
const ENTERPRISE = parsePlan({ status: "ACTIVE", offer: { code: "ENTERPRISE", name: "Enterprise" }, limits: { members: null, sharedBoards: null, invitedReaders: null, minRefreshSeconds: null }, features: {}, source: "MANUAL" })!;
const NONE = parsePlan({ status: "NONE", offer: null, limits: null, features: null })!;

function memory(): KeyValue {
  const kept = new Map<string, string>();
  return { get: (k) => kept.get(k) ?? null, set: (k, v) => void kept.set(k, v) };
}

describe("plan limits", () => {
  it("treats a null limit, no plan and an unknown plan as the app's own floor", () => {
    expect(refreshFloor(ENTERPRISE)).toBe(10);
    expect(refreshFloor(NONE)).toBe(10);
    expect(refreshFloor(null)).toBe(10);
    expect(refreshFloor(parsePlan({ status: "ACTIVE", offer: { code: "X" }, limits: { minRefreshSeconds: 999_999 } }))).toBe(86_400);
  });

  it("applies the last known plan when the platform cannot be read", () => {
    const store = memory();
    expect(planInForce(store, "norte", null)).toEqual({ plan: null, stale: true });
    expect(planInForce(store, "norte", STARTER)).toEqual({ plan: STARTER, stale: false });
    expect(planInForce(store, "norte", null)).toEqual({ plan: STARTER, stale: true });
    expect(lastPlan(store, "sur")).toBeNull();
    store.set("trama:plan:sur", "{no es json");
    expect(lastPlan(store, "sur")).toBeNull();
    store.set("trama:plan:sur", JSON.stringify({ tier: "FREE", limits: {} }));
    expect(lastPlan(store, "sur"), "a plan kept by an older version").toBeNull();
  });

  it("raises the refresh of new queries to the plan's floor, never lowers it", () => {
    expect(refreshFloor(STARTER)).toBe(60);
    const t = withRefreshFloor(geoTemplate(0, 0, 1), refreshFloor(STARTER));
    expect(Object.values(t.queries).map((q) => q.refresh.everySeconds)).toEqual([60, 300, 600]);
    expect(Object.values(geoTemplate(0, 0, 1).queries)[0].refresh.everySeconds).toBe(30);
  });
});

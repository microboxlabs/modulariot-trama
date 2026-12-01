// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parsePlan, type Plan } from "../platform/plan";
import { PlanScreen, planUrl, sourceText, type PlanScreenProps } from "./PlanScreen";

const FREE = parsePlan(JSON.parse(`{"product":"trama","tier":"FREE","source":"DEFAULT","validUntil":null,"limits":{"members":1,"boards":3,"nodesPerBoard":5,"minRefreshSeconds":60,"sharedBoards":1,"invitedReaders":3},"features":{"platformConnection":false,"teams":false,"earlyAccess":false,"saml":false}}`))!;
const ENTERPRISE = parsePlan({ product: "trama", tier: "ENTERPRISE", source: "MANUAL", validUntil: "2027-01-31T12:00:00Z", limits: { members: null, boards: null, nodesPerBoard: null, minRefreshSeconds: null, sharedBoards: null, invitedReaders: null }, features: {} })!;
const usage = async () => ({ boards: 2, maxConnectionNodesPerBoard: 4, sharedBoards: 0 });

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
});

async function mount(props: Partial<PlanScreenProps>) {
  await act(async () => root.render(<PlanScreen plan={FREE} stale={false} organization="norte" usage={usage} upgradeUrl={null} {...props} />));
}

const rows = () => [...host.querySelectorAll(".plan-row")].map((r) => [r.querySelector(".plan-row-label")?.textContent, r.querySelector(".plan-row-value")?.textContent]);
const buttons = () => [...host.querySelectorAll("button")].map((b) => b.textContent);

describe("Tu plan", () => {
  it("shows the tier and each limit against what this computer uses", async () => {
    await mount({});
    expect(host.querySelector(".plan-tier")?.textContent).toBe("Free");
    expect(rows()).toEqual([
      ["Pizarras", "2 de 3"],
      ["Nodos de datos por pizarra", "hasta 5"],
      ["Pizarras compartidas", "0 de 1"],
      ["Lectores invitados", "hasta 3"],
      ["Miembros", "hasta 1"],
      ["Actualización más frecuente", "cada 60 s"],
    ]);
    expect(host.textContent).toContain("La pizarra con más tiene 4.");
    expect(host.querySelectorAll(".plan-bar")).toHaveLength(3);
    expect(host.querySelector(".tiers")).toBeNull();
  });

  it("reads a null limit as Sin límite and says where the plan comes from", async () => {
    await mount({ plan: ENTERPRISE });
    expect(rows().every(([, value]) => value === "Sin límite")).toBe(true);
    expect(host.querySelector(".plan-bar")).toBeNull();
    expect(sourceText(ENTERPRISE, new Date("2026-12-01T12:00:00Z"))).toBe("Asignado por ModularIoT hasta el 31 de enero de 2027");
    expect(sourceText({ ...FREE, source: "PROMO", validUntil: "2027-03-31T12:00:00Z" }, new Date("2027-01-02T12:00:00Z"))).toBe("Promoción hasta el 31 de marzo");
    expect(sourceText(FREE)).toBeNull();
  });

  it("shows the last known plan without network, and says so", async () => {
    await mount({ stale: true });
    expect(host.textContent).toContain("Sin conexión. Se muestra el último plan conocido.");
    expect(rows()[0]).toEqual(["Pizarras", "2 de 3"]);
    await mount({ plan: null, stale: true });
    expect(host.textContent).toBe("No se pudo leer tu plan. Revisa tu conexión e inténtalo más tarde.");
  });

  it("offers Mejorar plan only when the build sets MIOT_PLAN_URL", async () => {
    expect(planUrl({})).toBeNull();
    expect(planUrl({ MIOT_PLAN_URL: " " })).toBeNull();
    expect(planUrl({ MIOT_PLAN_URL: "javascript:alert(1)" })).toBeNull();
    expect(planUrl({ MIOT_PLAN_URL: "https://modulariot.com/trama/planes" })).toBe("https://modulariot.com/trama/planes");
    expect(planUrl()).toBeNull();
    await mount({ upgradeUrl: planUrl() });
    expect(buttons()).not.toContain("Mejorar plan");
    await mount({ upgradeUrl: "https://modulariot.com/trama/planes" });
    expect(buttons()).toContain("Mejorar plan");
  });

  it("compares Free, Standard and Max when the platform lists them, with Enterprise apart", async () => {
    const tier = (t: Plan["tier"], boards: number | null): Plan => ({ ...FREE, tier: t, limits: { ...FREE.limits, boards } });
    await mount({ tiers: [tier("FREE", 3), tier("STANDARD", 30)] });
    expect(host.querySelector(".tiers")).toBeNull();
    await mount({ tiers: [tier("MAX", null), tier("FREE", 3), tier("STANDARD", 30)], upgradeUrl: "https://modulariot.com/trama/planes" });
    const head = [...host.querySelectorAll(".tier-table thead th")].map((th) => th.textContent);
    expect(head).toEqual(["Límite", "FreeTu plan", "Standard", "Max"]);
    const boards = [...host.querySelectorAll(".tier-table tbody tr")][0];
    expect([...boards.querySelectorAll("td")].map((td) => td.textContent)).toEqual(["hasta 3", "hasta 30", "Sin límite"]);
    expect(host.querySelector(".tier-enterprise")?.textContent).toContain("Hablemos");
  });
});

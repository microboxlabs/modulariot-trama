// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Connection } from "../dashboard/server";
import type { CreatedRunner, RunnerSummary } from "../sharing/contract";
import { Runners, type RunnersProps } from "./Runners";

const local = vi.hoisted(() => [
  { id: "c_ventas", name: "Ventas", type: "POSTGRESQL", target: "db.ejemplo.com:5432/ventas", settings: { host: "db.ejemplo.com", port: 5432, database: "ventas" }, credential: null },
  { id: "c_mapa", name: "Mapa", type: "MAPBOX", target: "", credential: null },
]);

vi.mock("../dashboard/server", () => ({ localServer: () => ({ listConnections: async () => local as unknown as Connection[] }) }));

const ID = "R".repeat(22);
const online: RunnerSummary = { id: ID, name: "Bodega", createdAt: "2026-12-24T10:00:00Z", lastSeenAt: "2026-12-24T10:05:00Z", online: true, connections: [{ id: "c_ventas", type: "POSTGRESQL" }, { id: "c_crm", type: "SALESFORCE" }] };
const fresh: RunnerSummary = { id: "N".repeat(22), name: "Planta", createdAt: "2026-12-24T11:00:00Z", lastSeenAt: null, online: false, connections: [] };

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

async function mount(list: RunnerSummary[]) {
  const api = {
    runners: vi.fn(async () => list),
    createRunner: vi.fn(async (name: string): Promise<CreatedRunner> => ({ ...fresh, name, token: `${fresh.id}.secreto-de-prueba` })),
    deleteRunner: vi.fn(async (id: string) => {
      list = list.filter((r) => r.id !== id);
    }),
  } satisfies RunnersProps["api"];
  await act(async () => root.render(<Runners api={api} server="https://trama.example.com" />));
  return api;
}

const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === text)!;
const row = (name: string) => host.querySelector<HTMLElement>(`section[aria-label="${name}"]`)!;

function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("Runners", () => {
  it("lists each runner with its state and the connections it serves", async () => {
    await mount([online, fresh]);
    expect(row("Bodega").textContent).toContain("Conectado");
    const conns = [...row("Bodega").querySelectorAll(".runner-conns li")];
    expect(conns.map((li) => li.textContent?.trim())).toEqual(["Ventas", "Salesforce · no está en este computador"]);
    expect(conns[1].getAttribute("title")).toBe("c_crm");
    expect(row("Planta").textContent).toContain("Desconectado · nunca se conectó");
  });

  it("shows the token once and a config with the connections ticked", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const api = await mount([]);
    await act(async () => button("Agregar nodo").click());
    act(() => type(host.querySelector<HTMLInputElement>("form input")!, "  Planta  "));
    await act(async () => button("Crear nodo").click());
    expect(api.createRunner).toHaveBeenCalledWith("Planta");
    expect(host.querySelector(".runner-token")?.textContent).toBe(`${fresh.id}.secreto-de-prueba`);
    await act(async () => button("Copiar clave").click());
    expect(writeText).toHaveBeenCalledWith(`${fresh.id}.secreto-de-prueba`);
    expect(button("Clave copiada")).toBeTruthy();

    const choices = [...host.querySelectorAll(".runner-choice")];
    expect(choices.map((c) => c.textContent?.trim())).toEqual(["VentasPostgreSQL"]);
    const config = () => host.querySelector(".runner-config")?.textContent;
    expect(config()).toBeUndefined();
    expect(host.textContent).toContain("Marca al menos una conexión.");
    expect(button("Copiar archivo").disabled).toBe(true);
    act(() => choices[0].querySelector("input")!.click());
    expect(host.textContent).not.toContain("Marca al menos una conexión.");
    expect(config()).toContain('url = "https://trama.example.com"');
    expect(config()).toContain('[connections."c_ventas"]');
    expect(config()).not.toContain("secreto-de-prueba");
    await act(async () => button("Copiar archivo").click());
    expect(writeText).toHaveBeenLastCalledWith(config());

    await act(async () => button("Listo").click());
    expect(host.textContent).not.toContain("secreto-de-prueba");
    expect(api.runners).toHaveBeenCalledTimes(3);
  });

  it("offers no file when this computer has no connection a runner can serve", async () => {
    const servable = local.splice(0, 1);
    try {
      await mount([]);
      await act(async () => button("Agregar nodo").click());
      act(() => type(host.querySelector<HTMLInputElement>("form input")!, "Planta"));
      await act(async () => button("Crear nodo").click());
      expect(host.textContent).toContain("Este computador no tiene conexiones que un nodo pueda atender.");
      expect(button("Copiar archivo")).toBeUndefined();
    } finally {
      local.unshift(...servable);
    }
  });

  it("removes a runner after the confirmation", async () => {
    const api = await mount([online, fresh]);
    await act(async () => row("Bodega").querySelector<HTMLButtonElement>(".app-actions button")!.click());
    expect(row("Bodega").textContent).toContain("Sus consultas vuelven a actualizarse solo desde este computador.");
    expect(api.deleteRunner).not.toHaveBeenCalled();
    await act(async () => button("Quitar nodo").click());
    expect(api.deleteRunner).toHaveBeenCalledWith(ID);
    expect(row("Bodega")).toBeNull();
    expect(row("Planta")).not.toBeNull();
  });
});

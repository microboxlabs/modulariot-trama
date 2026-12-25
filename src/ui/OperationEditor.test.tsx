// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Connection, OperationInput } from "../dashboard/server";
import { Operations } from "./Operations";

const crm = {
  id: "c2",
  name: "CRM",
  type: "SALESFORCE",
  isActive: true,
  target: "https://example.my.salesforce.com",
  settings: { apiVersion: "62.0" },
  updatedAt: "2026-12-05T00:00:00Z",
  credential: null,
  status: "active",
  health: { state: "ok", useCount: 0 },
  origin: "local",
} as unknown as Connection;

const saved: { id?: string; input: OperationInput }[] = [];
const server = vi.hoisted(() => ({
  listOperations: async (): Promise<unknown[]> => [],
  saveOperation: async (_c: string, _id: string | undefined, _input: unknown) => ({}),
}));

vi.mock("../dashboard/server", () => ({ localServer: () => server }));

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  saved.length = 0;
  server.saveOperation = async (_c, id, input) => {
    saved.push({ id, input: input as OperationInput });
    return {};
  };
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("A Salesforce operation", () => {
  it("is one SOQL statement without parameters", async () => {
    await act(async () => root.render(<Operations connection={crm} />));
    await act(async () => {});
    const add = [...host.querySelectorAll("button")].find((b) => b.textContent === "Nueva operación")!;
    await act(async () => add.click());
    const form = host.querySelector("form.conn-op-editor")!;
    expect(form.textContent).toContain("Consulta SOQL, una sola");
    expect(form.textContent).toContain("Sin parámetros: escribe los valores en la consulta.");
    expect(form.textContent).not.toContain("Agregar parámetro");
    await act(async () => type(form.querySelector<HTMLInputElement>('input[aria-label="Nombre"]')!, "Negocios abiertos"));
    await act(async () => type(form.querySelector("textarea")!, "SELECT Id, Amount FROM Opportunity WHERE IsClosed = false"));
    await act(async () => form.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    expect(saved).toHaveLength(1);
    expect(saved[0].input).toMatchObject({ name: "Negocios abiertos", kind: "SOQL", statement: "SELECT Id, Amount FROM Opportunity WHERE IsClosed = false", parameters: [] });
    expect(saved[0].input).not.toHaveProperty("path");
  });
});

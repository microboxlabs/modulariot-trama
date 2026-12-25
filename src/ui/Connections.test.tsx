// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Connection } from "../dashboard/server";
import { Connections, type ConnectionTarget, type NewConnectionTarget } from "./Connections";

const sales = {
  id: "c1",
  name: "Ventas",
  type: "POSTGRESQL",
  isActive: true,
  target: "db.example.com:5432/ventas",
  settings: { host: "db.example.com", port: 5432, database: "ventas" },
  updatedAt: "2026-12-05T00:00:00Z",
  credential: null,
  status: "missing_credential",
  health: { state: "untested", useCount: 0 },
  origin: "local",
} as unknown as Connection;

const server = vi.hoisted(() => ({ listConnections: async (): Promise<unknown[]> => [], listCredentials: async () => [], listOperations: async () => [], activity: async () => [] }));

vi.mock("../dashboard/server", () => ({ localServer: () => server, serviceAccountFromJson: () => null }));

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  server.listConnections = async () => [sales];
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function open(target: ConnectionTarget | NewConnectionTarget) {
  await act(async () => root.render(<Connections target={target} />));
  await act(async () => {});
}

describe("Connections opened by connection_open", () => {
  it("shows the connection's credential form with its first field focused", async () => {
    await open({ id: "c1", focus: "credential", seq: 1 });
    expect(host.querySelector("form.conn-editor")?.getAttribute("aria-label")).toBe("Editar Ventas");
    const pick = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((b) => b.textContent === "+ Nueva credencial");
    expect(pick?.getAttribute("aria-checked")).toBe("true");
    const user = host.querySelector<HTMLInputElement>(".conn-secret input");
    expect(user?.closest("label")?.textContent).toContain("Usuario");
    expect(document.activeElement).toBe(user);
  });

  it("shows the connection's details", async () => {
    await open({ id: "c1", focus: "details", seq: 1 });
    expect(host.querySelector(".detail")?.getAttribute("aria-label")).toBe("Ventas");
    expect(host.querySelector("form.conn-editor")).toBeNull();
  });
});

describe("Connections opened on a new connection", () => {
  it("shows the form for a new connection of the type", async () => {
    await open({ type: "MYSQL", seq: 1 });
    expect(host.querySelector("form.conn-editor")?.getAttribute("aria-label")).toBe("Nueva conexión MySQL");
  });
});

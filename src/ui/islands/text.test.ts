import { describe, expect, it } from "vitest";
import type { Island, Run } from "../../platform/islands";
import { healthLine, planLine, runErrorText, runLine, statusLine, tablesLine } from "./text";

const NOW = Date.parse("2026-12-24T12:00:00Z");

const island = (over: Partial<Island>): Island => ({
  id: "i1",
  name: "Bodega",
  placement: "CUSTOMER_NETWORK",
  status: "ENROLLED",
  online: true,
  transport: null,
  lastSeenAt: "2026-12-24T11:59:30Z",
  enrolledAt: null,
  createdAt: null,
  version: "0.1.0",
  encryptionKey: null,
  encryptionKeyId: null,
  plan: null,
  health: null,
  connections: [],
  boardServer: null,
  effective: null,
  lastRun: null,
  ...over,
});

const run = (over: Partial<Run>): Run => ({
  id: "r1",
  recipe: "ventas",
  requestId: null,
  startedAt: "2026-12-24T11:50:00Z",
  finishedAt: "2026-12-24T11:52:05Z",
  status: "ok",
  seconds: 125,
  rowsRead: 12500,
  tables: [],
  findingsOpen: 0,
  error: null,
  ...over,
});

describe("island texts", () => {
  it("says where the island stands", () => {
    expect(statusLine(island({}), NOW)).toBe("Conectada");
    expect(statusLine(island({ online: false, lastSeenAt: "2026-12-24T11:00:00Z" }), NOW)).toBe("Desconectada · vista hace 1 hora");
    expect(statusLine(island({ status: "PENDING", online: false }), NOW)).toBe("Esperando el alta");
    expect(statusLine(island({ status: "PENDING", online: false, placement: "MICROBOXLABS_CLOUD" }), NOW)).toBe("Microboxlabs la está instalando");
  });

  it("says how the plan went", () => {
    const plan = { number: 3, hash: "b", appliedHash: "b", applyStatus: "APPLIED" as const, applyError: null };
    expect(planLine(null)).toBeNull();
    expect(planLine(plan)).toBe("Plan aplicado");
    expect(planLine({ ...plan, appliedHash: "a" })).toBe("Aplicando el plan");
    expect(planLine({ ...plan, applyStatus: "APPLYING" })).toBe("Aplicando el plan");
    expect(planLine({ ...plan, applyStatus: "FAILED", applyError: "El plan no se pudo leer." })).toBe("El plan falló: El plan no se pudo leer.");
  });

  it("names a failed recipe from the island's health, also while the plan is healthy", () => {
    const health = { healthy: false, lastError: null, components: { recetas: { healthy: false, lastError: "ventas: source_failed" }, pizarras: { healthy: true, lastError: null } } };
    expect(healthLine(island({ health }))).toBe("Recetas: ventas, falló la lectura de una fuente");
    expect(healthLine(island({ health: { ...health, healthy: true } }))).toBe("Recetas: ventas, falló la lectura de una fuente");
    const fine = { healthy: true, lastError: null, components: { recetas: { healthy: true, lastError: null } } };
    expect(healthLine(island({ health: fine }))).toBeNull();
    expect(healthLine(island({ health: { ...fine, healthy: false, lastError: "El plan no se pudo leer" } }))).toBe("El plan no se pudo leer");
    expect(healthLine(island({ health: null }))).toBeNull();
  });

  it("describes a run and its error in Spanish", () => {
    expect(runLine(run({}), NOW)).toBe("Correcta · hace 8 min · 2 min 5 s · 12.500 filas leídas");
    expect(runLine(run({ status: "error", seconds: 3.5, rowsRead: null, findingsOpen: 2 }), NOW)).toBe("Falló · hace 8 min · 3,5 s · 2 hallazgos abiertos");
    expect(tablesLine(run({ tables: [{ table: "pedidos", rows: 1 }, { table: "clientes", rows: null }] }))).toBe("Tablas: pedidos (1 fila), clientes");
    expect(runErrorText({ code: "file_missing", stage: "source", message: null })).toBe("Falta un archivo (etapa: lectura)");
    expect(runErrorText({ code: "timeout", stage: null, message: "60 min" })).toBe("Pasó el tiempo máximo de la ejecución: 60 min");
    expect(runErrorText({ code: "otro", stage: "nueva", message: null })).toBe("Error otro (etapa: nueva)");
  });
});

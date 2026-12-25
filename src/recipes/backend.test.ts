import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { desktopRecipes } from "./backend";
import type { InstalledRecipe } from "./types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

// recipes_catalog as the app process serializes one Summary.
const SUMMARY = {
  id: "pedidos-atrasados",
  version: "1.2.0",
  title: "Pedidos atrasados",
  summary: "Cruza pedidos con despachos.",
  questions: ["¿Qué pedidos llegaron tarde?"],
  systems: [
    { role: "erp", type: "POSTGRESQL", label: "ERP", requires: ["Leer pedidos"] },
    { role: "planilla", type: "FILE", label: "Planilla", requires: [], notes: "Una fila por despacho." },
  ],
  parameters: [{ name: "desde", type: "date", title: "Desde", default: "2026-01-01", help: "Primer día." }],
  tables: [{ name: "atrasos", title: "Atrasos", description: "Un pedido por fila." }],
  boards: [{ path: "pizarras/1-resumen.json", title: "Resumen desde 2026-01-01" }],
  controls: [{ id: "sin-despacho", title: "Pedidos sin despacho", says: "Pedidos sin fecha de despacho.", severity: "critico" }],
  readme: "# Pedidos atrasados",
};

const ENTRY: InstalledRecipe = {
  recipeId: "pedidos-atrasados", version: "1.2.0", bindings: { erp: "pg1" }, parameters: { desde: "2026-01-01" },
  prepBoardId: "b_1", boardIds: ["b_2"], controlsBoardId: null, installedAt: "2026-12-01T00:00:00Z",
};

const answer = (byCommand: Record<string, unknown>) =>
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    const v = byCommand[cmd];
    if (v instanceof Error) throw v.message;
    return v;
  });

describe("desktop recipe commands", () => {
  beforeEach(() => vi.mocked(invoke).mockReset());

  it("reads the catalog once, with the board titles", async () => {
    answer({ recipes_catalog: [SUMMARY] });
    const backend = desktopRecipes();
    const [recipe] = await backend.catalog();
    await backend.catalog();
    expect(vi.mocked(invoke)).toHaveBeenCalledTimes(1);
    expect(recipe).toMatchObject({ id: "pedidos-atrasados", boards: ["Resumen desde 2026-01-01"], readme: "# Pedidos atrasados" });
    expect(recipe.systems[1]).toEqual({ role: "planilla", type: "FILE", label: "Planilla", requires: [], notes: "Una fila por despacho." });
    expect(recipe.controls).toEqual([{ id: "sin-despacho", title: "Pedidos sin despacho", says: "Pedidos sin fecha de despacho.", severity: "critico" }]);
  });

  it("expands with the bindings and reads the three kinds of boards", async () => {
    const board = (title: string) => ({ title, ops: [{ op: "add_node", kind: "note", x: 0, y: 0, text: title }] });
    answer({
      recipes_catalog: [SUMMARY],
      recipe_expand: { prepBoard: board("Preparación · Pedidos atrasados"), boards: [board("Resumen")], controlsBoard: null, tables: SUMMARY.tables },
    });
    const expansion = await desktopRecipes().expand({ recipeId: "pedidos-atrasados", connections: { erp: "pg1" }, parameters: { desde: "2026-02-01" } });
    expect(vi.mocked(invoke)).toHaveBeenLastCalledWith("recipe_expand", { recipeId: "pedidos-atrasados", bindings: { connections: { erp: "pg1" }, parameters: { desde: "2026-02-01" } } });
    expect(expansion).toEqual({ prep: board("Preparación · Pedidos atrasados"), boards: [board("Resumen")], controls: null });
  });

  it("reports a binding problem of the expansion as invalid_arguments", async () => {
    const problem = { recipe: "pedidos-atrasados", field: "parameters.desde", code: "bad_parameter", message: "Parameter \"desde\" must be a date written YYYY-MM-DD" };
    answer({ recipes_catalog: [SUMMARY], recipe_expand: new Error(JSON.stringify(problem)) });
    const request = { recipeId: "pedidos-atrasados", connections: { erp: "pg1" }, parameters: { desde: "2026-02-30" } };
    await expect(desktopRecipes().expand(request)).rejects.toMatchObject({ code: "invalid_arguments", message: problem.message });

    answer({ recipes_catalog: [SUMMARY], recipe_expand: new Error(JSON.stringify({ code: "recipe_not_found", message: "No recipe" })) });
    await expect(desktopRecipes().expand(request)).rejects.toMatchObject({ code: "recipe_not_found" });
  });

  it("reads and writes recetas.json", async () => {
    answer({ recipes_installed_read: null });
    expect(await desktopRecipes().readInstalled()).toEqual([]);
    answer({ recipes_installed_read: { format: 1, installed: [ENTRY] }, recipes_installed_write: null });
    const backend = desktopRecipes();
    expect(await backend.readInstalled()).toEqual([ENTRY]);
    await backend.writeInstalled([ENTRY]);
    expect(vi.mocked(invoke)).toHaveBeenLastCalledWith("recipes_installed_write", { value: { format: 1, installed: [ENTRY] } });
  });

  it("reports a damaged recetas.json as bad_json", async () => {
    answer({ recipes_installed_read: new Error(JSON.stringify({ code: "bad_json", message: "recetas.json of the project is not valid JSON: EOF" })) });
    await expect(desktopRecipes().readInstalled()).rejects.toMatchObject({ code: "bad_json" });
    answer({ recipes_installed_read: { format: 1 } });
    await expect(desktopRecipes().readInstalled()).rejects.toMatchObject({ code: "bad_json" });
  });

  it("names a command this build does not have", async () => {
    answer({ recipes_catalog: new Error("Command recipes_catalog not found") });
    await expect(desktopRecipes().catalog()).rejects.toMatchObject({ code: "unavailable" });
  });
});

// What the recipe dialog shows and the install form holds. React-free so it can be tested alone.
import type { PrepState } from "../../prep/types";
import { isDate } from "../../recipes/parse";
import { FILE_SYSTEM, type CatalogRecipe, type InstallRequest, type InstallResult, type InstalledRecipe, type ParameterValue, type RecipeParameter, type RecipeSystem } from "../../recipes/types";

export interface ConnectionChoice {
  id: string;
  name: string;
  type: string;
}

export interface Form {
  /** Role -> connection id; "" while none is chosen. */
  connections: Record<string, string>;
  /** As the inputs hold them: text for text, number and date, a boolean for boolean. */
  parameters: Record<string, string | boolean>;
}

export type View = { kind: "list" } | { kind: "detail"; id: string } | { kind: "install"; id: string };

export type Phase =
  | { kind: "idle" }
  | { kind: "boards" }
  | { kind: "prep"; result: InstallResult }
  | { kind: "failed"; message: string };

export interface RecipesState {
  catalog: CatalogRecipe[] | null;
  installed: InstalledRecipe[];
  connections: ConnectionChoice[] | null;
  loadError: string | null;
  view: View;
  form: Form;
  phase: Phase;
}

export type Action =
  | { type: "loaded"; catalog: CatalogRecipe[]; installed: InstalledRecipe[] }
  | { type: "loadFailed"; message: string }
  | { type: "connections"; list: ConnectionChoice[] }
  | { type: "open"; id: string }
  | { type: "list" }
  | { type: "install" }
  | { type: "back" }
  | { type: "pick"; role: string; connectionId: string }
  | { type: "set"; name: string; value: string | boolean }
  | { type: "installing" }
  | { type: "installed"; result: InstallResult }
  | { type: "installFailed"; message: string };

export const initialState: RecipesState = {
  catalog: null,
  installed: [],
  connections: null,
  loadError: null,
  view: { kind: "list" },
  form: { connections: {}, parameters: {} },
  phase: { kind: "idle" },
};

export const bound = (recipe: CatalogRecipe): RecipeSystem[] => recipe.systems.filter((s) => s.type !== FILE_SYSTEM);
export const files = (recipe: CatalogRecipe): RecipeSystem[] => recipe.systems.filter((s) => s.type === FILE_SYSTEM);
export const candidates = (system: RecipeSystem, list: ConnectionChoice[]): ConnectionChoice[] => list.filter((c) => c.type === system.type);

export function recipeOf(state: RecipesState): CatalogRecipe | null {
  const id = state.view.kind === "list" ? null : state.view.id;
  return state.catalog?.find((r) => r.id === id) ?? null;
}

export const inputOf = (p: RecipeParameter): string | boolean => {
  if (p.type === "boolean") return p.default === true;
  return p.default === null ? "" : String(p.default);
};

const onlyOne = (list: ConnectionChoice[]) => (list.length === 1 ? list[0] : null);

/** The connection of each role: the one kept when it still exists, a new one of the type, or the only one. */
function chooseConnections(recipe: CatalogRecipe, list: ConnectionChoice[], kept: Record<string, string>, before: ConnectionChoice[] | null): Record<string, string> {
  const known = new Set(before?.map((c) => c.id));
  return Object.fromEntries(bound(recipe).map((s) => {
    const options = candidates(s, list);
    if (options.some((c) => c.id === kept[s.role])) return [s.role, kept[s.role]];
    const added = before ? options.filter((c) => !known.has(c.id)) : [];
    const pick = onlyOne(added) ?? onlyOne(options);
    return [s.role, pick?.id ?? ""];
  }));
}

export function initialForm(recipe: CatalogRecipe, list: ConnectionChoice[]): Form {
  return {
    connections: chooseConnections(recipe, list, {}, null),
    parameters: Object.fromEntries(recipe.parameters.map((p) => [p.name, inputOf(p)])),
  };
}

export function parameterValue(p: RecipeParameter, raw: string | boolean | undefined): ParameterValue | { problem: string } {
  if (p.type === "boolean") return raw === true;
  const text = typeof raw === "string" ? raw.trim() : "";
  if (p.type === "text") return text;
  if (!text) return { problem: "Escribe un valor." };
  if (p.type === "date") return isDate(text) ? text : { problem: "Escribe una fecha." };
  const n = Number(text.replace(",", "."));
  return Number.isFinite(n) ? n : { problem: "Escribe un número." };
}

/** The install request the form describes, or per role and parameter what is missing. */
export function installRequest(recipe: CatalogRecipe, form: Form): { request: InstallRequest } | { problems: Record<string, string> } {
  const problems: Record<string, string> = {};
  const connections: Record<string, string> = {};
  for (const s of bound(recipe)) {
    const id = form.connections[s.role];
    if (id) connections[s.role] = id;
    else problems[s.role] = `Elige una conexión de ${s.label}.`;
  }
  const parameters: Record<string, ParameterValue> = {};
  for (const p of recipe.parameters) {
    const v = parameterValue(p, form.parameters[p.name]);
    if (typeof v === "object") problems[p.name] = v.problem;
    else parameters[p.name] = v;
  }
  return Object.keys(problems).length ? { problems } : { request: { recipeId: recipe.id, connections, parameters } };
}

/** The project's entry for the recipe while one of its boards exists. */
export function liveEntry(recipeId: string, installed: InstalledRecipe[], boards: ReadonlySet<string>): InstalledRecipe | null {
  return installed.find((e) => e.recipeId === recipeId && entryBoards(e).some((id) => boards.has(id))) ?? null;
}

export const entryBoards = (e: InstalledRecipe): string[] => [...e.boardIds, e.prepBoardId, ...(e.controlsBoardId ? [e.controlsBoardId] : [])];

/** Titles of the boards an install creates, in order. */
export function createdBoards(recipe: CatalogRecipe): string[] {
  return [`Preparación · ${recipe.title}`, ...recipe.boards, ...(recipe.controls.length ? [`Controles · ${recipe.title}`] : [])];
}

const quoteList = (names: string[]) => names.map((n) => `«${n}»`).join(", ");

const DAMAGED = "No se pudo leer recetas.json de este proyecto. Revisa el archivo o bórralo para empezar de nuevo.";

/** What the dialog says when the catalog or recetas.json cannot be read. */
export function loadErrorText(error: { code: string; message: string }): string {
  return error.code === "bad_json" ? DAMAGED : `No se pudo leer el catálogo de recetas: ${error.message}`;
}

/** What the person reads when an install fails. */
export function errorText(error: { code: string; message: string; [k: string]: unknown }, recipe: CatalogRecipe): string {
  switch (error.code) {
    case "bad_json":
      return DAMAGED;
    case "missing_connection":
      return `Elige una conexión de ${typeof error.label === "string" ? error.label : "cada sistema"}.`;
    case "table_name_taken": {
      const names = Array.isArray(error.tables) ? [...new Set(error.tables.map((t: { name?: unknown }) => String(t?.name)))] : [];
      if (names.length === 1) return `Otra pizarra del proyecto ya publica la tabla ${quoteList(names)}.`;
      return names.length ? `Otras pizarras del proyecto ya publican las tablas ${quoteList(names)}.` : "Otra pizarra del proyecto ya publica una tabla de esta receta.";
    }
    case "already_installed":
      return `«${recipe.title}» ya está instalada en este proyecto.`;
    case "recipe_not_found":
      return "Esta versión de Trama no tiene esa receta.";
    case "invalid_arguments":
      return "Revisa los valores de la receta.";
    case "invalid_recipe":
      return "La receta tiene un error y no se instaló.";
    case "unsupported":
    case "unavailable":
      return "Esta versión de Trama no puede instalar recetas.";
    default:
      return `No se pudo instalar la receta: ${error.message}`;
  }
}

/** The first analysis board when the preparation ended with every node ready, else the preparation board. */
export function boardToOpen(result: InstallResult, state: PrepState | undefined): string {
  const { prepBoardId, boardIds } = result.installed;
  if (!boardIds.length || result.runId === null) return prepBoardId;
  const run = state?.run?.id === result.runId ? state.run : undefined;
  if (run?.status !== "done") return prepBoardId;
  const pending = Object.values(state!.nodes).some((n) => n.status === "waiting_file" || n.status === "error" || n.status === "needs_review");
  return pending ? prepBoardId : boardIds[0];
}

/** True once the run the install started has ended, or when none started. */
export function runEnded(result: InstallResult, state: PrepState | undefined): boolean {
  if (result.runId === null) return true;
  return state?.run?.id === result.runId && state.run.status !== "running";
}

export function reduce(state: RecipesState, action: Action): RecipesState {
  switch (action.type) {
    case "loaded":
      return { ...state, catalog: action.catalog, installed: action.installed, loadError: null };
    case "loadFailed":
      return { ...state, loadError: action.message };
    case "connections": {
      const recipe = state.view.kind === "install" ? recipeOf(state) : null;
      const form = recipe ? { ...state.form, connections: chooseConnections(recipe, action.list, state.form.connections, state.connections) } : state.form;
      return { ...state, connections: action.list, form };
    }
    case "open":
      return { ...state, view: { kind: "detail", id: action.id }, phase: { kind: "idle" } };
    case "list":
      return state.phase.kind === "boards" ? state : { ...state, view: { kind: "list" }, phase: { kind: "idle" } };
    case "install": {
      const recipe = recipeOf(state);
      if (!recipe) return state;
      return { ...state, view: { kind: "install", id: recipe.id }, form: initialForm(recipe, state.connections ?? []), phase: { kind: "idle" } };
    }
    case "back":
      if (state.phase.kind === "boards" || state.phase.kind === "prep") return state;
      if (state.view.kind === "install") return { ...state, view: { kind: "detail", id: state.view.id }, phase: { kind: "idle" } };
      return { ...state, view: { kind: "list" }, phase: { kind: "idle" } };
    case "pick":
      return { ...state, form: { ...state.form, connections: { ...state.form.connections, [action.role]: action.connectionId } } };
    case "set":
      return { ...state, form: { ...state.form, parameters: { ...state.form.parameters, [action.name]: action.value } } };
    case "installing":
      return { ...state, phase: { kind: "boards" } };
    case "installed": {
      const entry = action.result.installed;
      return { ...state, installed: [...state.installed.filter((e) => e.recipeId !== entry.recipeId), entry], phase: { kind: "prep", result: action.result } };
    }
    case "installFailed":
      return { ...state, phase: { kind: "failed", message: action.message } };
  }
}

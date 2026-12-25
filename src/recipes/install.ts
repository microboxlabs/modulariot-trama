// Installs a recipe in the open project: checks the request, creates the preparation, analysis and
// controls boards with the board tools of the agent dispatcher, records them in recetas.json and
// starts the preparation run.
import { MAX_OPS } from "../mcp/patch";
import { codedError, RecipeError } from "./errors";
import { isDate } from "./parse";
import { FILE_SYSTEM, type BoardTemplate, type CatalogRecipe, type InstallRequest, type InstallResult, type InstalledRecipe, type ParameterValue, type RecipeBackend, type RecipeParameter } from "./types";

export interface BoardProblem {
  index: number;
  code: string;
  message: string;
}

/** What installing needs from the app. */
export interface InstallDeps {
  backend: RecipeBackend;
  /** The connection with this id on this computer, null when there is none. */
  connection(id: string): Promise<{ id: string; type: string } | null>;
  /** Tables the project publishes, and the table nodes of its boards. */
  tables(): Promise<{ name: string; board: string }[]>;
  boardExists(id: string): Promise<boolean>;
  /** board_patch's checks of `ops` on a new board; empty when they pass. */
  check(ops: unknown[]): Promise<BoardProblem[]>;
  create(title: string): Promise<{ boardId: string; revision: string }>;
  patch(boardId: string, ifMatch: string, ops: unknown[], summary: string): Promise<{ revision: string; created: Record<string, string> }>;
  remove(boardId: string, ifMatch: string): Promise<void>;
  /** prep_run on the board. */
  runPrep(boardId: string): Promise<{ runId: string | null }>;
  now(): string;
}

const REF_FIELDS = ["id", "from", "to", "queryId"];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** `ops` in patches of at most MAX_OPS operations. */
export function chunks(ops: unknown[]): unknown[][] {
  const out: unknown[][] = [];
  for (let i = 0; i < ops.length; i += MAX_OPS) out.push(ops.slice(i, i + MAX_OPS));
  return out;
}

/** `op` with the refs an earlier patch created replaced by their ids. */
export function withIds(op: unknown, created: Record<string, string>): unknown {
  if (!isObj(op)) return op;
  const out = { ...op };
  for (const k of REF_FIELDS) {
    const v = out[k];
    if (typeof v === "string" && Object.hasOwn(created, v)) out[k] = created[v];
  }
  return out;
}

/** Why `value` does not fit `p`, or null. */
function parameterProblem(p: RecipeParameter, value: unknown): string | null {
  switch (p.type) {
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? null : "a number";
    case "boolean":
      return typeof value === "boolean" ? null : "true or false";
    case "date":
      return typeof value === "string" && isDate(value) ? null : "a date YYYY-MM-DD";
    default:
      return typeof value === "string" ? null : "text";
  }
}

/** The parameter values to install with: given ones checked, the rest from the defaults. */
export function parameterValues(recipe: CatalogRecipe, given: Record<string, unknown>): Record<string, ParameterValue> {
  const unknown = Object.keys(given).filter((k) => !recipe.parameters.some((p) => p.name === k));
  if (unknown.length) {
    throw new RecipeError("invalid_arguments", `Unknown parameter(s): ${unknown.join(", ")}. The recipe takes ${recipe.parameters.map((p) => p.name).join(", ") || "none"}.`);
  }
  const out: Record<string, ParameterValue> = {};
  for (const p of recipe.parameters) {
    const value = Object.hasOwn(given, p.name) ? given[p.name] : p.default;
    if (value === null || value === undefined) throw new RecipeError("invalid_arguments", `parameters.${p.name} needs a value: ${p.title}.`);
    const problem = parameterProblem(p, value);
    if (problem) throw new RecipeError("invalid_arguments", `parameters.${p.name} must be ${problem}.`);
    out[p.name] = value as ParameterValue;
  }
  return out;
}

/** The connection of each role, checked against the connections of this computer. */
async function bindingsOf(recipe: CatalogRecipe, given: Record<string, string>, deps: InstallDeps): Promise<Record<string, string>> {
  const roles = recipe.systems.filter((s) => s.type !== FILE_SYSTEM);
  const unknown = Object.keys(given).filter((k) => !roles.some((s) => s.role === k));
  if (unknown.length) {
    throw new RecipeError("invalid_arguments", `Unknown role(s) in connections: ${unknown.join(", ")}. The recipe binds ${roles.map((s) => s.role).join(", ") || "none"}.`);
  }
  const out: Record<string, string> = {};
  for (const s of roles) {
    const id = given[s.role];
    const missing = (message: string) => new RecipeError("missing_connection", message, { role: s.role, type: s.type, label: s.label });
    if (typeof id !== "string" || !id) throw missing(`Role "${s.role}" needs a ${s.label} connection (type ${s.type}). Call connection_list, or ask the person to create one.`);
    const c = await deps.connection(id);
    if (!c) throw missing(`No connection "${id}" on this computer for role "${s.role}". Call connection_list.`);
    if (c.type !== s.type) throw missing(`Connection "${id}" is ${c.type}; role "${s.role}" needs ${s.type} (${s.label}).`);
    out[s.role] = id;
  }
  return out;
}

async function liveEntries(entries: InstalledRecipe[], recipeId: string, deps: InstallDeps): Promise<InstalledRecipe | null> {
  for (const e of entries.filter((x) => x.recipeId === recipeId)) {
    const ids = [e.prepBoardId, ...e.boardIds, ...(e.controlsBoardId ? [e.controlsBoardId] : [])];
    for (const id of ids) if (await deps.boardExists(id)) return e;
  }
  return null;
}

interface Created {
  boardId: string;
  revision: string;
}

async function build(template: BoardTemplate, summary: string, deps: InstallDeps, made: Created[]): Promise<string> {
  const board = await deps.create(template.title);
  const entry: Created = { boardId: board.boardId, revision: board.revision };
  made.push(entry);
  let created: Record<string, string> = {};
  for (const part of chunks(template.ops)) {
    const next = await deps.patch(entry.boardId, entry.revision, part.map((op) => withIds(op, created)), summary);
    entry.revision = next.revision;
    created = { ...created, ...next.created };
  }
  return entry.boardId;
}

async function rollBack(made: Created[], deps: InstallDeps) {
  for (const b of made.toReversed()) await deps.remove(b.boardId, b.revision).catch(() => {});
}

export async function installRecipe(request: InstallRequest, deps: InstallDeps): Promise<InstallResult> {
  const recipe = (await deps.backend.catalog()).find((r) => r.id === request.recipeId);
  if (!recipe) throw new RecipeError("recipe_not_found", `No recipe "${request.recipeId}" in the catalog. Call recipe_list.`);
  const entries = await deps.backend.readInstalled();
  const live = await liveEntries(entries, recipe.id, deps);
  if (live) throw new RecipeError("already_installed", `"${recipe.title}" is already installed in this project (version ${live.version}).`, { installed: live });
  const parameters = parameterValues(recipe, request.parameters);
  const connections = await bindingsOf(recipe, request.connections, deps);
  const names = new Set(recipe.tables.map((t) => t.name));
  const named = (await deps.tables()).filter((t) => names.has(t.name));
  // A deleted board's tables are free: the new board replaces them when it publishes.
  const exists = await Promise.all(named.map((t) => deps.boardExists(t.board)));
  const taken = named.filter((_, i) => exists[i]);
  if (taken.length) {
    const list = [...new Set(taken.map((t) => t.name))].join(", ");
    throw new RecipeError("table_name_taken", `Other boards of the project publish ${list}. Installing would replace their tables.`, { tables: taken });
  }

  const expansion = await deps.backend.expand({ recipeId: recipe.id, connections, parameters });
  const templates = [expansion.prep, ...expansion.boards, ...(expansion.controls ? [expansion.controls] : [])];
  for (const [i, t] of templates.entries()) {
    const problems = t.ops.length ? await deps.check(t.ops) : [];
    if (problems.length) throw new RecipeError("invalid_recipe", `The board «${t.title}» of the recipe breaks the board rules; nothing was created.`, { board: i, problems });
  }

  const made: Created[] = [];
  const summary = `Instaló la receta «${recipe.title}»`;
  let entry: InstalledRecipe;
  try {
    const ids: string[] = [];
    for (const t of templates) ids.push(await build(t, summary, deps, made));
    entry = {
      recipeId: recipe.id,
      version: recipe.version,
      bindings: connections,
      parameters,
      prepBoardId: ids[0],
      boardIds: ids.slice(1, 1 + expansion.boards.length),
      controlsBoardId: expansion.controls ? ids.at(-1)! : null,
      installedAt: deps.now(),
    };
    await deps.backend.writeInstalled([...entries.filter((e) => e.recipeId !== recipe.id), entry]);
  } catch (e) {
    await rollBack(made, deps);
    throw e;
  }
  try {
    const { runId } = await deps.runPrep(entry.prepBoardId);
    return { installed: entry, runId };
  } catch (e) {
    return { installed: entry, runId: null, prepError: codedError(e) };
  }
}

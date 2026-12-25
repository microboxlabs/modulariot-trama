// The tools recipe_list and recipe_install. Installing builds its boards with the dispatcher's own
// board_create, board_patch, board_delete and prep_run.
import { produce } from "immer";
import { emptyBoard, type BoardDoc } from "../board/document";
import { isTableNode, prepName } from "../board/prep";
import { RecipeError } from "../recipes/errors";
import { chunks, installRecipe, withIds, type BoardProblem, type InstallDeps } from "../recipes/install";
import type { InstallRequest, RecipeBackend } from "../recipes/types";
import type { AgentHost, Reply } from "./agent";
import { applyPlan, planPatch, type Catalog, type RefreshFloor } from "./patch";

/** The dispatcher's board tools, acting for one agent. */
export interface BoardTools {
  create(title: string): Promise<{ boardId: string; revision: string }>;
  patch(boardId: string, ifMatch: string, ops: unknown[], summary: string): Promise<{ revision: string; created: Record<string, string> }>;
  remove(boardId: string, ifMatch: string): Promise<void>;
  runPrep(boardId: string): Promise<{ runId: string | null }>;
  /** What board_patch checks queries against. */
  catalog(): Promise<Catalog>;
  floor(): RefreshFloor | null;
}

/** board_patch's checks of `ops` on a new board, in patches of the size install sends. */
export function checkOps(ops: unknown[], catalog: Catalog, floor: RefreshFloor | null): BoardProblem[] {
  let doc = emptyBoard();
  let created: Record<string, string> = {};
  let offset = 0;
  for (const part of chunks(ops)) {
    const planned = planPatch(doc, part.map((op) => withIds(op, created)), undefined, catalog, floor);
    if ("problems" in planned) return planned.problems.map((p) => (p.index < 0 ? p : { ...p, index: p.index + offset }));
    const { plan } = planned;
    doc = produce(doc, (d) => applyPlan(d, plan));
    created = { ...created, ...plan.created };
    offset += part.length;
  }
  return [];
}

/** Tables the project publishes and the table nodes of its boards, the open board as it is in the window. */
async function projectTables(host: AgentHost): Promise<{ name: string; board: string }[]> {
  const published = (await host.prep?.()?.tables().catch(() => null)) ?? [];
  const open = host.current()?.get();
  const docs = await Promise.all((await host.list()).map((b) => (b.id === open?.id ? Promise.resolve(open) : host.load(b.id).catch(() => null))));
  const declared = docs.flatMap((d: BoardDoc | null) => (d ? Object.values(d.nodes).filter(isTableNode).map((n) => ({ name: prepName(n), board: d.id })) : []));
  return [...published.map((t) => ({ name: t.name, board: t.board })), ...declared];
}

export function installDeps(host: AgentHost, backend: RecipeBackend, tools: BoardTools): InstallDeps {
  return {
    backend,
    connection: async (id) => {
      const c = await host.connection?.(id);
      return c ? { id: c.id, type: c.type } : null;
    },
    tables: () => projectTables(host),
    boardExists: (id) => host.load(id).then(() => true, () => false),
    check: async (ops) => checkOps(ops, await tools.catalog(), tools.floor()),
    create: (title) => tools.create(title),
    patch: (boardId, ifMatch, ops, summary) => tools.patch(boardId, ifMatch, ops, summary),
    remove: (boardId, ifMatch) => tools.remove(boardId, ifMatch),
    runPrep: (boardId) => tools.runPrep(boardId),
    now: () => new Date().toISOString(),
  };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function installArgs(args: Record<string, unknown>): InstallRequest {
  const extra = Object.keys(args).filter((k) => !["recipeId", "connections", "parameters"].includes(k));
  if (extra.length) throw new RecipeError("invalid_arguments", `Unknown argument(s): ${extra.join(", ")}.`);
  const { recipeId, connections = {}, parameters = {} } = args;
  if (typeof recipeId !== "string" || !recipeId) throw new RecipeError("invalid_arguments", "recipeId must be a recipe id from recipe_list.");
  if (!isObj(connections) || !Object.values(connections).every((v) => typeof v === "string")) {
    throw new RecipeError("invalid_arguments", "connections must map each system role to a connection id: {\"<role>\": \"<connectionId>\"}.");
  }
  if (!isObj(parameters)) throw new RecipeError("invalid_arguments", "parameters must be an object: {\"<name>\": value}.");
  return { recipeId, connections: connections as Record<string, string>, parameters: parameters as InstallRequest["parameters"] };
}

/** Answers recipe_list and recipe_install. Errors of the board tools are thrown as they come. */
export async function recipeTool(name: string, args: Record<string, unknown>, host: AgentHost, tools: BoardTools): Promise<Reply> {
  try {
    const backend = host.recipes?.();
    if (!backend) throw new RecipeError("unsupported", "Recipes need the Trama desktop app.");
    if (name === "recipe_list") {
      if (Object.keys(args).length) throw new RecipeError("invalid_arguments", `Unknown argument(s): ${Object.keys(args).join(", ")}.`);
      const [recipes, installed] = await Promise.all([backend.catalog(), backend.readInstalled()]);
      return { ok: { recipes, installed } };
    }
    return { ok: await installRecipe(installArgs(args), installDeps(host, backend, tools)) };
  } catch (e) {
    if (e instanceof RecipeError) return { error: { code: e.code, message: e.message, ...e.extra } };
    throw e;
  }
}

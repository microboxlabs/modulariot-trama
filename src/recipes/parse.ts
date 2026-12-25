// Reads what the app process answers for recipes, and the project's recetas.json, into the app's types.
import { RecipeError } from "./errors";
import { FILE_SYSTEM, type BoardTemplate, type CatalogRecipe, type Expansion, type InstalledRecipe, type ParameterKind, type ParameterValue, type RecipeParameter } from "./types";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const texts = (v: unknown): string[] => {
  if (typeof v === "string") return v ? [v] : [];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
};
const objects = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isObj) : []);
const isValue = (v: unknown): v is ParameterValue => typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));
const KINDS = new Set<ParameterKind>(["text", "number", "date", "boolean"]);

/** `YYYY-MM-DD` naming a day that exists. */
export function isDate(text: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(Date.parse(text)) && new Date(text).toISOString().startsWith(text);
}

/** A board template path such as `pizarras/2-proveedores-tarde.json` as a title: «Proveedores tarde». */
export function titleOfPath(path: string): string {
  const base = path.split("/").pop()!.replace(/\.json$/i, "").replace(/^\d+[-_]/, "").replace(/[-_]+/g, " ").trim();
  return base ? base[0].toUpperCase() + base.slice(1) : path;
}

function boardTitles(raw: Record<string, unknown>, manifest: Record<string, unknown>): string[] {
  const given = raw.boardTitles ?? raw.boards;
  const list = Array.isArray(given) ? given : manifest.boards;
  if (!Array.isArray(list)) return [];
  return list.flatMap((b) => {
    if (isObj(b) && typeof b.title === "string") return [b.title];
    if (typeof b === "string") return [b.endsWith(".json") ? titleOfPath(b) : b];
    return [];
  });
}

function parameterOf(p: Record<string, unknown>): RecipeParameter {
  const type = KINDS.has(p.type as ParameterKind) ? (p.type as ParameterKind) : "text";
  return {
    name: text(p.name),
    type,
    title: text(p.title, text(p.name)),
    default: isValue(p.default) ? p.default : null,
    ...(typeof p.help === "string" && p.help ? { help: p.help } : {}),
  };
}

/** One catalog entry: a manifest, flat or under `manifest`, with its LEEME and board titles. */
export function recipeOf(raw: unknown): CatalogRecipe | null {
  if (!isObj(raw)) return null;
  const m = isObj(raw.manifest) ? raw.manifest : raw;
  const id = text(m.id);
  if (!id) return null;
  return {
    id,
    version: text(m.version, "0.0.0"),
    title: text(m.title, id),
    summary: text(m.summary),
    questions: texts(m.questions),
    systems: objects(m.systems).map((s) => ({
      role: text(s.role),
      type: text(s.type, FILE_SYSTEM),
      label: text(s.label, text(s.type)),
      requires: texts(s.requires),
      ...(typeof s.notes === "string" && s.notes ? { notes: s.notes } : {}),
    })),
    parameters: objects(m.parameters).map(parameterOf),
    tables: objects(m.tables).map((t) => ({ name: text(t.name), title: text(t.title, text(t.name)), description: text(t.description) })),
    boards: boardTitles(raw, m),
    controls: objects(m.controls).map((c) => ({ id: text(c.id), title: text(c.title), says: text(c.says), severity: c.severity === "critico" ? "critico" : "aviso" })),
    readme: text(raw.readme ?? raw.leeme ?? m.readme),
  };
}

export function parseCatalog(raw: unknown): CatalogRecipe[] {
  const list = isObj(raw) && Array.isArray(raw.recipes) ? raw.recipes : raw;
  return Array.isArray(list) ? list.flatMap((r) => recipeOf(r) ?? []) : [];
}

function templateOf(raw: unknown, fallbackTitle: string): BoardTemplate {
  if (!isObj(raw) || !Array.isArray(raw.ops)) throw new Error("recipe_expand returned a board without ops.");
  return { title: text(raw.title, fallbackTitle).trim() || fallbackTitle, ops: raw.ops };
}

/** `recipe_expand`'s answer: `{prep, boards, controls}`; `prepBoard` and `controlsBoard` are read too. */
export function parseExpansion(raw: unknown, recipeTitle: string): Expansion {
  if (!isObj(raw)) throw new Error("recipe_expand returned no boards.");
  const controls = raw.controls ?? raw.controlsBoard ?? null;
  return {
    prep: templateOf(raw.prep ?? raw.prepBoard, `Preparación · ${recipeTitle}`),
    boards: (Array.isArray(raw.boards) ? raw.boards : []).map((b, i) => templateOf(b, `${recipeTitle} ${i + 1}`)),
    controls: controls === null ? null : templateOf(controls, `Controles · ${recipeTitle}`),
  };
}

export const INSTALLED_FORMAT = 1;

function entryOf(raw: unknown): InstalledRecipe | null {
  if (!isObj(raw) || typeof raw.recipeId !== "string" || typeof raw.prepBoardId !== "string") return null;
  const record = (v: unknown) => (isObj(v) ? v : {});
  return {
    recipeId: raw.recipeId,
    version: text(raw.version),
    bindings: Object.fromEntries(Object.entries(record(raw.bindings)).filter((e): e is [string, string] => typeof e[1] === "string")),
    parameters: Object.fromEntries(Object.entries(record(raw.parameters)).filter((e): e is [string, ParameterValue] => isValue(e[1]))),
    prepBoardId: raw.prepBoardId,
    boardIds: texts(raw.boardIds),
    controlsBoardId: typeof raw.controlsBoardId === "string" ? raw.controlsBoardId : null,
    installedAt: text(raw.installedAt),
  };
}

/** The content of recetas.json; null is a project without the file. Throws bad_json on a value that is not one. */
export function parseInstalled(raw: unknown): InstalledRecipe[] {
  if (raw === null || raw === undefined) return [];
  if (!isObj(raw) || !Array.isArray(raw.installed)) throw new RecipeError("bad_json", "recetas.json of the project has no list \"installed\".");
  return raw.installed.flatMap((e) => entryOf(e) ?? []);
}

export function installedValue(entries: InstalledRecipe[]): { format: number; installed: InstalledRecipe[] } {
  return { format: INSTALLED_FORMAT, installed: entries };
}

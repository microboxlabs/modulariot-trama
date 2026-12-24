// Browser dev build only: the recipes of the repo's recetas/ folder expanded into boards here, as
// trama-recipes does in the desktop app, and recetas.json in localStorage.
import { PROJECT_SCOPED } from "../board/document";
import { RecipeError } from "./errors";
import { installedValue, parseInstalled, recipeOf } from "./parse";
import { FILE_SYSTEM, type BoardTemplate, type Bindings, type CatalogRecipe, type Expansion, type RecipeBackend } from "./types";
import { SAMPLE, SAMPLE_CONNECTED } from "./sample";

interface Column {
  name: string;
  type: string;
}

interface RawControl {
  id: string;
  title: string;
  says: string;
  severity?: string;
  sql: string;
  key?: string[];
  message?: string;
  labels?: Record<string, string>;
}

/** receta.json, the fields this file reads; the rest go to the catalog as they are. */
export interface RawManifest {
  id: string;
  version: string;
  title: string;
  systems: { role: string; type: string; label: string; requires?: string[] | string; notes?: string }[];
  sources: { name: string; title: string; system: string; statement?: string; expects?: Column[]; example?: { rows: unknown[][] } }[];
  steps: { name: string; title: string; technique: string; says: string; inputs: string[]; code: string; main?: string; key?: string[]; checks?: unknown[] }[];
  tables: { name: string; title: string; input: string; description: string; columns?: Record<string, string>; checks?: unknown[] }[];
  boards: string[];
  controls: RawControl[];
  [k: string]: unknown;
}

/** A recipe folder: its manifest and its other files by path inside the folder. */
export interface RawPackage {
  manifest: RawManifest;
  files: Record<string, unknown>;
}

const manifests = import.meta.glob<RawManifest>("/recetas/*/receta.json", { eager: true, import: "default" });
const texts = import.meta.glob<string>(["/recetas/*/LEEME.md", "/recetas/*/pasos/*.sql"], { eager: true, query: "?raw", import: "default" });
const templates = import.meta.glob<unknown>("/recetas/*/pizarras/*.json", { eager: true, import: "default" });

/** The packages of recetas/, or the built-in samples while the folder has none. */
export function repoPackages(): RawPackage[] {
  const byFolder = new Map<string, RawPackage>();
  for (const [path, manifest] of Object.entries(manifests)) byFolder.set(path.split("/")[2], { manifest, files: {} });
  for (const [path, value] of [...Object.entries(texts), ...Object.entries(templates)]) {
    const [, , folder, ...rest] = path.split("/");
    const pkg = byFolder.get(folder);
    if (pkg) pkg.files[rest.join("/")] = value;
  }
  const list = [...byFolder.values()].sort((a, b) => a.manifest.title.localeCompare(b.manifest.title, "es"));
  return list.length ? list : [SAMPLE, SAMPLE_CONNECTED];
}

const isTemplate = (v: unknown): v is BoardTemplate => typeof v === "object" && v !== null && Array.isArray((v as BoardTemplate).ops);

function boardTemplates(pkg: RawPackage, parameters: Bindings["parameters"] = defaults(pkg.manifest)): BoardTemplate[] {
  return pkg.manifest.boards.flatMap((path) => {
    const t = pkg.files[path];
    return isTemplate(t) ? [{ title: withParameters(t.title, parameters), ops: t.ops.map((op) => filled(op, parameters, false)) }] : [];
  });
}

function defaults(m: RawManifest): Bindings["parameters"] {
  const list = Array.isArray(m.parameters) ? (m.parameters as { name: string; default: Bindings["parameters"][string] }[]) : [];
  return Object.fromEntries(list.map((p) => [p.name, p.default]));
}

/** `value` with parameters in its strings; SQL quoting inside `statement`. */
function filled(value: unknown, parameters: Bindings["parameters"], sql: boolean): unknown {
  if (typeof value === "string") return withParameters(value, parameters, sql);
  if (Array.isArray(value)) return value.map((v) => filled(v, parameters, sql));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, filled(v, parameters, sql || k === "statement")]));
}

export function catalogOf(pkg: RawPackage): CatalogRecipe {
  const readme = pkg.files["LEEME.md"];
  return recipeOf({ manifest: pkg.manifest, readme: typeof readme === "string" ? readme : "", boards: boardTemplates(pkg).map((t) => t.title) })!;
}

/** `text` with each `{{name}}` replaced by the parameter's value; `sql` doubles the quotes of a text value. */
export function withParameters(text: string, parameters: Bindings["parameters"], sql = false): string {
  return text.replace(/\{\{([a-z][a-z0-9_]*)\}\}/g, (all, name: string) => {
    if (!Object.hasOwn(parameters, name)) return all;
    const v = parameters[name];
    return typeof v === "string" && sql ? v.replaceAll("'", "''") : String(v);
  });
}

const COLUMN = 420;
const ROW = 190;
const QUERY_X = -420;
const SOURCE_H = 104;
const PILL_H = 56;
const EVERY_S = 3600;
const TIMEOUT_S = 60;
const QUERY_KIND: Record<string, string> = { SAP_ODATA: "ODATA", SALESFORCE: "SOQL", ODOO: "ODOO" };

function stepSpec(s: RawManifest["steps"][number], code: string) {
  const extra = { ...(s.main ? { main: s.main } : {}), ...(s.key ? { key: s.key } : {}), ...(s.checks?.length ? { checks: s.checks } : {}) };
  return { name: s.name, title: s.title, technique: s.technique, says: s.says, language: "sql", code, ...extra };
}

function tableSpec(t: RawManifest["tables"][number]) {
  const extra = { ...(t.columns && Object.keys(t.columns).length ? { columns: t.columns } : {}), ...(t.checks?.length ? { checks: t.checks } : {}) };
  return { name: t.name, title: t.title, description: t.description, ...extra };
}

/** The preparation board: per source a query node on its connection (none for a file), then steps and tables, left to right. */
export function prepTemplate(m: RawManifest, files: RawPackage["files"], b: Bindings): BoardTemplate {
  const depth = new Map<string, number>(m.sources.map((s) => [s.name, 0]));
  for (const s of m.steps) depth.set(s.name, 1 + Math.max(0, ...s.inputs.map((i) => depth.get(i) ?? 0)));
  for (const t of m.tables) depth.set(t.name, 1 + (depth.get(t.input) ?? 0));
  const rows = new Map<number, number>();
  const place = (name: string) => {
    const col = depth.get(name) ?? 0;
    const row = rows.get(col) ?? 0;
    rows.set(col, row + 1);
    return { x: col * COLUMN, y: row * ROW };
  };
  const sql = (text: string) => withParameters(text, b.parameters, true);
  const ops: unknown[] = [];
  m.sources.forEach((s, i) => {
    const at = place(s.name);
    const system = m.systems.find((x) => x.role === s.system);
    const file = !system || system.type === FILE_SYSTEM;
    const spec = { name: s.name, title: s.title, origin: { type: file ? "file" : "query" }, expects: { columns: s.expects ?? [] }, ...(file && s.example ? { example: s.example } : {}) };
    if (!file) {
      const kind = QUERY_KIND[system.type] ?? "SQL";
      ops.push(
        { op: "add_query", ref: `q-${i}`, connectionId: b.connections[s.system], kind, statement: sql(s.statement ?? ""), title: s.title, everySeconds: EVERY_S, timeoutSeconds: TIMEOUT_S },
        { op: "add_node", ref: `nq-${i}`, kind: "query", x: QUERY_X, y: at.y + (SOURCE_H - PILL_H) / 2, queryId: `q-${i}` },
      );
    }
    ops.push({ op: "add_node", ref: s.name, kind: "source", ...at, spec });
    if (!file) ops.push({ op: "add_edge", from: `nq-${i}`, to: s.name });
  });
  for (const s of m.steps) {
    const code = files[s.code];
    ops.push({ op: "add_node", ref: s.name, kind: "step", ...place(s.name), spec: stepSpec(s, sql(typeof code === "string" ? code.trim() : "")) });
    for (const input of s.inputs) ops.push({ op: "add_edge", from: input, to: s.name });
  }
  for (const t of m.tables) {
    ops.push({ op: "add_node", ref: t.name, kind: "table", ...place(t.name), spec: tableSpec(t) }, { op: "add_edge", from: t.input, to: t.name });
  }
  return { title: `Preparación · ${m.title}`, ops };
}

const SEVERITY: Record<string, string> = { critico: "[Crítico]{.red}", aviso: "[Aviso]{.yellow}" };

const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;

function trimSemicolons(sql: string): string {
  let end = sql.length;
  while (sql[end - 1] === ";") end--;
  return sql.slice(0, end);
}

/** The control's SELECT on its board: with `labels`, only those columns, under their headers. */
function boardStatement(c: RawControl): string {
  const sql = c.sql.trim();
  const labels = Object.entries(c.labels ?? {});
  if (!labels.length) return sql;
  const columns = labels.map(([column, label]) => `${ident(column)} as ${ident(label)}`).join(", ");
  return `select ${columns} from (\n${trimSemicolons(sql)}\n)`;
}

/** Per control a note and a table of its findings, read from the project's tables. */
export function controlsTemplate(m: RawManifest): BoardTemplate | null {
  if (!m.controls.length) return null;
  const ops = m.controls.flatMap((c, i) => {
    const y = i * 380;
    const text = `### ${c.title}\n\n${c.says}\n\nSeveridad: **${SEVERITY[c.severity ?? "aviso"] ?? SEVERITY.aviso}**. Cada fila es un hallazgo.`;
    const header = (column: string) => (c.labels && Object.hasOwn(c.labels, column) ? c.labels[column] : column);
    const key = c.key ?? [];
    const formats = key.map((k) => ({ column: header(k), rules: [], display: "code", tone: false }));
    const spec = { label: c.title, ...(key.length === 1 ? { key: header(key[0]) } : {}), formats };
    return [
      { op: "add_node", ref: `nota-${i}`, kind: "note", x: 0, y, w: 360, h: 220, text },
      { op: "add_query", ref: `q-${i}`, connectionId: PROJECT_SCOPED, kind: "SQL", statement: boardStatement(c), title: c.title },
      { op: "add_node", ref: `nq-${i}`, kind: "query", x: 400, y: y + (320 - PILL_H) / 2, queryId: `q-${i}` },
      { op: "add_node", ref: `vista-${i}`, kind: "live", x: 720, y, w: 560, h: 320, view: { kind: "table", spec } },
      { op: "add_edge", from: `nq-${i}`, to: `vista-${i}` },
    ];
  });
  return { title: `Controles · ${m.title}`, ops };
}

export function expandPackage(pkg: RawPackage, b: Bindings): Expansion {
  const parameters = { ...defaults(pkg.manifest), ...b.parameters };
  return { prep: prepTemplate(pkg.manifest, pkg.files, { ...b, parameters }), boards: boardTemplates(pkg, parameters), controls: controlsTemplate(pkg.manifest) };
}

const KEY = "trama:recetas:";

type Store = Pick<Storage, "getItem" | "setItem">;

export function simulatedRecipes(project: string, packages: RawPackage[] = repoPackages(), store: Store = localStorage): RecipeBackend {
  return {
    catalog: async () => packages.map(catalogOf),
    async expand({ recipeId, connections, parameters }) {
      const pkg = packages.find((p) => p.manifest.id === recipeId);
      if (!pkg) throw new RecipeError("recipe_not_found", `No recipe "${recipeId}".`);
      return expandPackage(pkg, { connections, parameters });
    },
    readInstalled: async () => {
      const text = store.getItem(KEY + project);
      let value: unknown = null;
      try {
        value = text ? JSON.parse(text) : null;
      } catch (e) {
        throw new RecipeError("bad_json", `recetas.json of the project is not valid JSON: ${(e as Error).message}`);
      }
      return parseInstalled(value);
    },
    writeInstalled: async (entries) => store.setItem(KEY + project, JSON.stringify(installedValue(entries))),
  };
}

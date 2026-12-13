// In-memory stand-in for the engine in the browser build: invented row counts from the recipe, a run that
// takes a few seconds, generated rows and profiles. It lets the interface be built and photographed.
import type { ColumnType, SourceSpec, StepSpec } from "../board/prep";
import { sqlIdentifiers, worstQuality } from "./readers";
import type { PrepTransport } from "./transport";
import type { Capability, CapabilityProgress, ColumnProfile, Manifest, NodeState, PrepError, PrepRun, PrepState, PrepUpdate, PrepUsage, Quality, Recipe, RecipeNode, RowsPage } from "./types";

export const FILE_ROWS = 8_931;
export const QUERY_ROWS = 2_480;
/** Share of the main input a step with a key leaves out. */
export const LEFT_OUT = 0.035;
export const NODE_MS = 700;

const FILE_COLUMNS: NonNullable<NodeState["columns"]> = [
  { name: "id", type: "text", complete: 1 },
  { name: "fecha", type: "date", complete: 0.98 },
  { name: "nombre", type: "text", complete: 0.94 },
  { name: "cantidad", type: "number", complete: 0.9 },
];

interface Board {
  recipe: Recipe;
  done: Map<string, { fingerprint: string; state: NodeState }>;
  loads: Map<string, NonNullable<NodeState["load"]>>;
  /** Python steps by node: the code the person approved. */
  approved: Map<string, string>;
  run?: PrepRun;
  timer?: ReturnType<typeof setTimeout>;
}

const nowIso = () => new Date().toISOString();

const ENGINE_TYPE: Record<ColumnType, string> = { text: "VARCHAR", number: "DOUBLE", integer: "BIGINT", date: "DATE", datetime: "TIMESTAMP", boolean: "BOOLEAN" };

/** The column a join adds: named after its second input. */
const JOINED = (input: string): NonNullable<NodeState["columns"]>[number] => ({ name: `${input}_id`, type: "text", complete: 0.91 });

/** The first name the SQL reads with `from` or `join` that is not one of `inputs`, as the engine reports it. */
function unknownInput(code: string, inputs: string[]): string | null {
  for (const m of code.matchAll(/\b(?:from|join)\s+([a-z][a-z0-9_]*)/gi)) if (!inputs.includes(m[1])) return m[1];
  return null;
}

/** A value of `type` for row `i`, the same every time. */
function cell(type: ColumnType, name: string, i: number): unknown {
  const n = (i * 7919 + name.length * 104_729) % 1000;
  if (type === "integer") return n;
  if (type === "number") return Math.round(n * 13.7) / 10;
  if (type === "boolean") return n % 3 !== 0;
  if (type === "date") return `2026-${String((n % 12) + 1).padStart(2, "0")}-${String((n % 28) + 1).padStart(2, "0")}`;
  if (type === "datetime") return `2026-12-${String((n % 28) + 1).padStart(2, "0")}T${String(n % 24).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}:00Z`;
  return `${name}_${(n % 97) + 1}`;
}

/** Tables the simulation published, by name, for the browser build's project connection. */
const published = new Map<string, Pick<NodeState, "columns" | "quality">>();

const CATEGORIES = [["Harina", "Azúcar", "Envases", "Fruta fresca", "Aceite", "Leche en polvo"], ["Bodega 1", "Bodega 2", "Patio", "Cámara"]];
const ROWS_PER_QUERY = 24;
const AGGREGATE = /\b(sum|count|avg|min|max|round)\s*\(|[-+*/]/i;

/** What a SELECT lists before its first `from`, from the first `select` that has one. */
function selectList(sql: string): string | undefined {
  for (const m of sql.matchAll(/\bselect\s+/gi)) {
    const at = m.index + m[0].length;
    const rest = sql.slice(at);
    const end = rest.search(/\sfrom\s/i);
    if (end >= 0) return rest.slice(0, end).trimEnd();
    if (m[0].length > 7 && /^from\s/i.test(rest)) return "";
  }
  return undefined;
}

/** The word an item ends with, before an optional closing double quote: the alias or the column. */
function lastWord(item: string): string | undefined {
  const t = item.endsWith('"') ? item.slice(0, -1) : item;
  let i = t.length;
  while (i > 0 && /\w/.test(t[i - 1])) i--;
  return i < t.length ? t.slice(i) : undefined;
}

function guessedType(item: string, name: string): ColumnType {
  if (AGGREGATE.test(item)) return "number";
  return /fecha|dia|date/i.test(name) ? "date" : "text";
}

/** The output columns of a SELECT and their types: aliases or last names, `*` from the tables it reads. */
function selected(sql: string, tables: Pick<NodeState, "columns">[]): { name: string; type: ColumnType }[] {
  const list = selectList(sql) ?? "*";
  const known = tables.flatMap((t) => t.columns ?? []);
  const items: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i <= list.length; i++) {
    const c = list[i];
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if ((c === "," && depth === 0) || i === list.length) {
      items.push(list.slice(start, i).trim());
      start = i + 1;
    }
  }
  return items.flatMap((item) => {
    if (item === "*" || item.endsWith(".*")) return known.map((c) => ({ name: c.name, type: c.type }));
    const name = lastWord(item) ?? item;
    const type = known.find((c) => c.name === name)?.type ?? guessedType(item, name);
    return [{ name, type }];
  });
}

/** The browser build's answer to a query on the project data: invented rows for the columns it selects from published tables. */
export function simulatedProjectQuery(sql: string, limit: number): { columns: string[]; rows: Record<string, unknown>[]; rowCount: number; truncated: boolean; quality?: "example" | "sample" } {
  const ids = sqlIdentifiers(sql);
  const tables = [...published].filter(([name]) => ids.has(name)).map(([, t]) => t);
  if (!tables.length) throw Object.assign(new Error("The query reads no published table of the project"), { kind: "upstream", code: "unknown_table" });
  const cols = selected(sql, tables);
  const rows = Array.from({ length: ROWS_PER_QUERY }, (_, r) => {
    let text = 0;
    return Object.fromEntries(cols.map((c, i) => {
      if (c.type === "text") {
        const set = CATEGORIES[Math.min(text++, 1)];
        return [c.name, set[r % set.length]];
      }
      if (c.type === "date" || c.type === "datetime") return [c.name, `2026-12-${String(1 + Math.floor(r / 6)).padStart(2, "0")}`];
      if (c.type === "boolean") return [c.name, r % 3 !== 0];
      return [c.name, Math.round(60 + 340 * Math.abs(Math.sin(r * 1.7 + i)))];
    }));
  });
  const quality = worstQuality(tables.map((t) => t.quality));
  return { columns: cols.map((c) => c.name), rows: rows.slice(0, limit), rowCount: rows.length, truncated: rows.length > limit, ...(quality ? { quality } : {}) };
}

/** Columns the simulation marks incomplete leave about one row in ten empty. */
const blank = (name: string, i: number) => name.endsWith("_id") && name !== "id" && (i * 31 + name.length) % 11 === 0;

export function simulatedPrepTransport(): PrepTransport {
  const boards = new Map<string, Board>();
  const listeners = new Set<(u: PrepUpdate) => void>();
  const progress = new Set<(p: CapabilityProgress) => void>();
  const capabilities: Capability[] = [
    { name: "engine", version: "1.4.3", bytes: 31_000_000, status: "ready" },
    { name: "python", version: "0.9.17", bytes: 19_000_000, status: "missing" },
  ];
  let day = { date: "", usage: { runs: 0, seconds: 0, rowsRead: 0, bytesRead: 0, bytesStored: 0 } as PrepUsage };
  const today = () => {
    const date = nowIso().slice(0, 10);
    if (day.date !== date) day = { date, usage: { runs: 0, seconds: 0, rowsRead: 0, bytesRead: 0, bytesStored: 0 } };
    return day.usage;
  };
  /** Adds a finished run to the day's totals: rows and bytes its sources read, bytes its tables wrote. */
  const count = (b: Board, run: NonNullable<Board["run"]>) => {
    const u = today();
    u.runs++;
    u.seconds += (Date.parse(run.finishedAt ?? nowIso()) - Date.parse(run.startedAt)) / 1000;
    for (const id of run.order) {
      const n = nodeOf(b, id);
      const s = b.done.get(id)?.state;
      if (n?.kind === "source") {
        u.rowsRead += s?.rowsOut ?? 0;
        u.bytesRead += s?.load?.bytes ?? 0;
      } else if (n?.kind === "table") u.bytesStored += (s?.rowsOut ?? 0) * 46;
    }
  };
  const key = (project: string, board: string) => `${project}\n${board}`;
  const boardOf = (project: string, recipe: Recipe): Board => {
    const k = key(project, recipe.board);
    const b = boards.get(k) ?? { recipe, done: new Map(), loads: new Map(), approved: new Map() };
    b.recipe = recipe;
    boards.set(k, b);
    return b;
  };
  const nodeOf = (b: Board, id: string) => b.recipe.nodes.find((n) => n.id === id);

  const fingerprints = (b: Board): Map<string, string> => {
    const out = new Map<string, string>();
    for (const n of b.recipe.nodes) out.set(n.id, JSON.stringify([n.spec, n.inputs.map((i) => out.get(i)), b.loads.get(n.id)?.id]));
    return out;
  };

  const columnsOf = (b: Board, n: RecipeNode | undefined, seen = new Set<string>()): NonNullable<NodeState["columns"]> => {
    if (!n || seen.has(n.id)) return [];
    seen.add(n.id);
    if (n.kind === "source") {
      const expects = (n.spec as SourceSpec).expects;
      return expects ? expects.columns.map((c) => ({ ...c, complete: 1 })) : FILE_COLUMNS;
    }
    const main = n.kind === "step" ? (n.spec as StepSpec).main : undefined;
    const input = b.recipe.nodes.find((x) => n.inputs.includes(x.id) && (!main || x.name === main)) ?? nodeOf(b, n.inputs[0]);
    const columns = columnsOf(b, input, seen);
    const other = nodeOf(b, n.inputs.find((i) => i !== input?.id) ?? "");
    return n.kind === "step" && (n.spec as StepSpec).technique === "join" && other ? [...columns, JOINED(other.name)] : columns;
  };

  const sourceResult = (b: Board, n: RecipeNode, columns: NonNullable<NodeState["columns"]>): NodeState => {
    const spec = n.spec as SourceSpec;
    const load = b.loads.get(n.id);
    const example = !load && spec.example;
    let rows: number;
    if (example) rows = spec.example!.rows.length;
    else rows = spec.origin.type === "query" ? QUERY_ROWS : FILE_ROWS;
    return { status: "done", quality: example ? "example" : "complete", rowsOut: rows, columns, ...(load ? { load } : {}) };
  };

  /** The error of a SQL step that reads a name that is not one of its inputs. */
  const sqlInputError = (b: Board, n: RecipeNode): NodeState | undefined => {
    if (n.kind !== "step" || (n.spec as StepSpec).language !== "sql") return undefined;
    const names = n.inputs.map((i) => nodeOf(b, i)?.name ?? "");
    const unknown = unknownInput((n.spec as StepSpec).code, names);
    if (unknown) return { status: "error", error: { code: "unknown_input", message: `Step ${n.name} reads ${unknown}, which is not one of its inputs (${names.join(", ")})` } satisfies PrepError };
    return undefined;
  };

  const mainInput = (b: Board, n: RecipeNode): string => {
    if (n.kind !== "step") return n.inputs[0];
    return b.recipe.nodes.find((x) => n.inputs.includes(x.id) && x.name === (n.spec as StepSpec).main)?.id ?? n.inputs[0];
  };

  const checksOf = (n: RecipeNode) => ((n.spec as StepSpec).checks ?? []).map((_, i) => ({ ok: i % 2 === 0, failing: i % 2 === 0 ? 0 : 3 }));

  /** Rows and quality of a node as a run would find them, from its inputs' results. */
  const result = (b: Board, n: RecipeNode, states: Record<string, NodeState>): NodeState => {
    const columns = columnsOf(b, n);
    if (n.kind === "source") return sourceResult(b, n, columns);
    const failed = sqlInputError(b, n);
    if (failed) return failed;
    const rowsIn = states[mainInput(b, n)]?.rowsOut ?? 0;
    const keyed = n.kind === "step" && !!(n.spec as StepSpec).key?.length;
    const left = keyed ? Math.round(rowsIn * LEFT_OUT) : 0;
    const quality: Quality = n.inputs.some((i) => states[i]?.quality === "example") ? "example" : "complete";
    return { status: "done", quality, rowsIn, rowsOut: rowsIn - left, ...(keyed ? { rowsLeftOut: left, duplicates: 0 } : {}), columns, checks: checksOf(n) };
  };

  const unapproved = (b: Board, n: RecipeNode) => n.kind === "step" && (n.spec as StepSpec).language === "python" && b.approved.get(n.id) !== (n.spec as StepSpec).code;

  const waitsForFile = (b: Board, n: RecipeNode) => n.kind === "source" && !b.loads.has(n.id) && !(n.spec as SourceSpec).example && (n.spec as SourceSpec).origin.type === "file";

  const nodeSnapshot = (b: Board, n: RecipeNode, fp: Map<string, string>): NodeState => {
    const done = b.done.get(n.id);
    const queued = b.run?.status === "running" && b.run.order.includes(n.id);
    const load = b.loads.get(n.id);
    if (b.run?.current === n.id) return { status: "running", ...(load ? { load } : {}) };
    if (done && done.fingerprint === fp.get(n.id)) return done.state;
    if (queued) return { status: "queued" };
    if (waitsForFile(b, n)) return { status: "waiting_file" };
    return { status: unapproved(b, n) ? "needs_review" : "stale" };
  };

  const snapshot = (b: Board): PrepState => {
    const fp = fingerprints(b);
    const nodes: Record<string, NodeState> = {};
    for (const n of b.recipe.nodes) nodes[n.id] = nodeSnapshot(b, n, fp);
    return { board: b.recipe.board, nodes, ...(b.run ? { run: b.run } : {}), engine: "ready" };
  };

  const emit = (project: string, b: Board) => {
    const u = { project, board: b.recipe.board, state: snapshot(b) };
    listeners.forEach((fn) => fn(u));
  };

  const step = (project: string, b: Board, at: number) => {
    const run = b.run!;
    const id = run.order[at];
    if (!id) {
      b.run = { ...run, status: "done", current: undefined, finishedAt: nowIso() };
      count(b, b.run);
      return emit(project, b);
    }
    b.run = { ...run, current: id };
    emit(project, b);
    b.timer = setTimeout(() => {
      const n = nodeOf(b, id);
      const state = n ? { ...result(b, n, snapshot({ ...b, run: undefined }).nodes), at: nowIso(), seconds: NODE_MS / 1000 } : undefined;
      if (state) b.done.set(id, { fingerprint: fingerprints(b).get(id)!, state });
      if (n?.kind === "table" && state?.status === "done") published.set(n.name, { columns: state.columns, quality: state.quality });
      if (state?.status === "error") {
        b.run = { ...b.run!, status: "error", current: undefined, finishedAt: nowIso() };
        return emit(project, b);
      }
      step(project, b, at + 1);
    }, NODE_MS);
  };

  const rowsOf = (b: Board, node: string, tab: string): Omit<RowsPage, "rows"> => {
    const n = nodeOf(b, node);
    const s = b.done.get(node)?.state;
    const main = n?.kind === "step" ? (b.recipe.nodes.find((x) => n.inputs.includes(x.id) && x.name === (n.spec as StepSpec).main) ?? nodeOf(b, n.inputs[0])) : undefined;
    const cols = tab === "in" || tab === "out" ? columnsOf(b, main) : columnsOf(b, n);
    let total = s?.rowsOut ?? 0;
    if (tab === "in") total = s?.rowsIn ?? 0;
    else if (tab === "out") total = s?.rowsLeftOut ?? 0;
    else if (tab.startsWith("check:")) total = s?.checks?.[Number(tab.slice(6))]?.failing ?? 0;
    return { columns: cols.map((c) => ({ name: c.name, type: c.type, engineType: ENGINE_TYPE[c.type] })), total };
  };

  /** The example rows a node shows: a source's own, through the tables that copy it. */
  const exampleOf = (b: Board, n: RecipeNode | undefined): unknown[][] | undefined => {
    if (n?.kind === "table") return exampleOf(b, nodeOf(b, n.inputs[0]));
    return n?.kind === "source" && !b.loads.has(n.id) ? (n.spec as SourceSpec).example?.rows : undefined;
  };

  return {
    async state(project, recipe) {
      return snapshot(boardOf(project, recipe));
    },
    async run(project, recipe, options) {
      const b = boardOf(project, recipe);
      if (b.run?.status === "running") throw Object.assign(new Error(`Board ${recipe.board} is already running.`), { code: "busy" }) satisfies PrepError;
      for (const id of options.reload ?? []) b.loads.set(id, { ...(b.loads.get(id) ?? { id: "" }), id: nowIso() });
      const current = snapshot(b).nodes;
      const wanted = new Set(options.nodes ?? recipe.nodes.filter((n) => current[n.id].status !== "done").map((n) => n.id));
      const order: string[] = [];
      const blocked = new Set<string>();
      for (const n of recipe.nodes) {
        if (current[n.id].status === "waiting_file" || current[n.id].status === "needs_review" || n.inputs.some((i) => blocked.has(i))) blocked.add(n.id);
        else if (wanted.has(n.id) || n.inputs.some((i) => order.includes(i))) order.push(n.id);
      }
      const runId = `r_${Date.now().toString(36)}`;
      b.run = { id: runId, status: "running", pass: "complete", order, startedAt: nowIso() };
      step(project, b, 0);
      return { runId };
    },
    async cancel(project, board) {
      const b = boards.get(key(project, board));
      if (b?.run?.status !== "running") return;
      clearTimeout(b.timer);
      b.run = { ...b.run, status: "cancelled", current: undefined, finishedAt: nowIso() };
      emit(project, b);
    },
    async loadFile(project, recipe, node, file) {
      const b = boardOf(project, recipe);
      const name = ("path" in file ? file.path : file.token).split(/[\\/]/).pop() || "archivo.xlsx";
      b.loads.set(node, { id: nowIso().replace(/[-:]|\.\d+/g, ""), file: name, bytes: 412_345 });
      emit(project, b);
      return snapshot(b);
    },
    async fileProfile(_project, file) {
      const name = "path" in file ? file.path : "archivo.xlsx";
      const format = name.split(".").pop()?.toLowerCase() ?? "csv";
      const columns = FILE_COLUMNS.map((c) => ({ ...c, samples: [0, 1, 2].map((i) => String(cell(c.type, c.name, i))) }));
      return { format, ...(format.startsWith("xls") ? { sheets: ["Hoja1", "Resumen"] } : {}), headerRow: 1, ...(format === "csv" ? { encoding: "utf-8", delimiter: "," } : {}), columns, rows: FILE_ROWS, preview: [0, 1, 2, 3, 4].map((i) => columns.map((c) => cell(c.type, c.name, i))) };
    },
    async rows(project, board, node, tab, offset, limit) {
      const b = boards.get(key(project, board));
      if (!b) return { columns: [], rows: [], total: 0 };
      const { columns, total } = rowsOf(b, node, tab);
      const n = Math.max(0, Math.min(limit, 500, total - offset));
      const example = tab === "result" ? exampleOf(b, nodeOf(b, node)) : undefined;
      const value = (c: (typeof columns)[number], i: number, at: number) => {
        if (example) return example[at]?.[i] ?? null;
        return blank(c.name, at) ? null : cell(c.type, c.name, at);
      };
      const rows = Array.from({ length: n }, (_, k) => Object.fromEntries(columns.map((c, i) => [c.name, value(c, i, offset + k)])));
      return { columns, rows, total };
    },
    async profile(project, board, node) {
      const b = boards.get(key(project, board));
      if (!b) return [];
      const { columns, total } = rowsOf(b, node, "result");
      const states = b.done.get(node)?.state.columns ?? [];
      return columns.map(({ name, type }): ColumnProfile => {
        const complete = states.find((c) => c.name === name)?.complete ?? 1;
        const values = Array.from({ length: 40 }, (_, i) => cell(type, name, i));
        const sorted = values.toSorted((x, y) => String(x).localeCompare(String(y), "es", { numeric: true }));
        const numeric = type === "number" || type === "integer" || type === "date" || type === "datetime";
        return {
          name, type, rows: total, complete, distinct: Math.min(total, 40),
          min: sorted[0] as ColumnProfile["min"], max: sorted.at(-1) as ColumnProfile["max"],
          top: sorted.slice(0, 10).map((v, i) => ({ value: String(v), count: Math.max(1, Math.round(total / (i + 4))) })),
          ...(numeric ? { bins: Array.from({ length: 7 }, (_, i) => ({ from: sorted[i * 5] as string | number, to: sorted[i * 5 + 5] as string | number, count: Math.round(total / (2 + Math.abs(3 - i) + (name.length % 3) * (i % 2))) })) } : {}),
        };
      });
    },
    async tables(project) {
      const out: Manifest[] = [];
      for (const [k, b] of boards) {
        if (!k.startsWith(`${project}\n`)) continue;
        for (const n of b.recipe.nodes) {
          const s = b.done.get(n.id)?.state;
          if (n.kind !== "table" || !s) continue;
          const spec = n.spec as { title?: string; description: string };
          out.push({
            name: n.name, ...(spec.title ? { title: spec.title } : {}), description: spec.description, board: b.recipe.board, node: n.id,
            columns: (s.columns ?? []).map((c) => ({ ...c, distinct: Math.round((s.rowsOut ?? 0) * 0.8) })),
            rows: s.rowsOut ?? 0, bytes: (s.rowsOut ?? 0) * 46, quality: s.quality ?? "complete", recipe: b.done.get(n.id)!.fingerprint.slice(0, 16), publishedAt: s.at ?? nowIso(), checks: [],
          });
        }
      }
      return out;
    },
    async approve(project, board, node) {
      const b = boards.get(key(project, board));
      const n = b && nodeOf(b, node);
      if (!b || n?.kind !== "step") return;
      b.approved.set(node, (n.spec as StepSpec).code);
      emit(project, b);
    },
    async capabilities() {
      return capabilities.map((c) => ({ ...c }));
    },
    async installCapability(name) {
      const c = capabilities.find((x) => x.name === name);
      if (c?.status !== "missing") return;
      c.status = "installing";
      const phases: CapabilityProgress["phase"][] = ["download", "download", "verify", "extract", "done"];
      phases.forEach((phase, i) =>
        setTimeout(() => {
          if (phase === "done") c.status = "ready";
          const p = { name, received: Math.round((c.bytes * Math.min(i + 1, 2)) / 2), total: c.bytes, phase };
          progress.forEach((fn) => fn(p));
        }, 400 * (i + 1)),
      );
    },
    async usage() {
      return { ...today() };
    },
    async listen(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async listenProgress(fn) {
      progress.add(fn);
      return () => progress.delete(fn);
    },
  };
}

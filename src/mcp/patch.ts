import { DEFAULT_STYLE, STYLE_FIELDS, STYLE_VALUES, type NoteStyle } from "../board/note/style";
import {
  DEFAULT_REFRESH_S,
  dropUnusedQueries,
  isLive,
  MAX_REFRESH_S,
  MIN_REFRESH_S,
  MAX_TIMEOUT_S,
  MIN_TIMEOUT_S,
  newId as defaultNewId,
  OPEN,
  ORGANIZATION_SCOPED,
  PILL,
  takesStatement,
  topZ,
  type BoardDoc,
  type BoardEdge,
  type BoardNode,
  type BoardQuery,
  type LiveView,
  type ParameterType,
  type QueryKind,
  type QueryPaging,
  type QueryParameter,
} from "../board/document";
import { MIN_H, MIN_W } from "../board/geometry";
import { PALETTES } from "../board/kinds/color";
import { keysOf, KINDS, kindOf, mapSpec, parseSpec } from "../board/kinds";
import { isExpanded, isFoldable, keepOneSource, queryNodeOf, setExpanded } from "../board/query";
import { FILTER_SIZE, filterSpecOf, filterSpecSchema, type FilterSpec } from "../board/filter";
import { boardFields, isPrepKind, isPrepNode, isSourceNode, isTableNode, NAME, parsePrepSpec, PREP_SIZE, prepName, SHEET, specFields, type PrepKind, type PrepSpec, type SourceNode } from "../board/prep";

export const MAX_OPS = 200;
export const MAX_SIZE = 4000;
export const MAX_COORD = 1_000_000;
export const MAX_TEXT = 20_000;
export const MAX_TITLE = 200;
export const MAX_STATEMENT = 20_000;
export const MAX_PATH = 1024;
export const MAX_PARAMETERS = 100;
export const NOTE_W = 220;
export const NOTE_H = 140;

export interface Problem {
  index: number;
  code: string;
  message: string;
}

type NewNode = Omit<BoardNode, "id" | "x" | "y" | "z">;
type NodeFields = Partial<Pick<BoardNode, "x" | "y" | "w" | "h" | "view">> & { filter?: FilterSpec; palette?: string | null; prep?: PrepSpec };

type Resolved =
  | { op: "add_node"; node: Omit<BoardNode, "z"> }
  | { op: "update_node"; id: string; fields: NodeFields; text?: string; expanded?: boolean; style?: Partial<NoteStyle> }
  | { op: "add_query"; id: string; query: BoardQuery }
  | { op: "update_query"; id: string; query: BoardQuery }
  | { op: "remove_query"; id: string }
  | { op: "remove_node"; id: string }
  | { op: "add_edge"; edge: BoardEdge }
  | { op: "remove_edge"; id: string }
  | { op: "set_title"; title: string }
  | { op: "set_palette"; palette: string | null };

export interface Plan {
  steps: Resolved[];
  /** ref name -> id assigned to it. */
  created: Record<string, string>;
}

/** Connections of this computer by id, with the query kind their type runs (undefined: none). */
export type Catalog = Map<string, QueryKind | undefined>;

/** The plan's shortest refresh interval, when it is above the app's own. */
export interface RefreshFloor {
  seconds: number;
  plan: string;
}

const QUERY_FIELDS = ["connectionId", "statement", "path", "rows", "paging", "parameters", "everySeconds", "timeoutSeconds", "title", "paused"];

const FIELDS: Record<string, string[]> = {
  add_node: ["op", "ref", "kind", "x", "y", "w", "h", "text", "queryId", "view", "palette", "expanded", "filter", "spec", ...STYLE_FIELDS],
  update_node: ["op", "id", "x", "y", "w", "h", "text", "view", "palette", "expanded", "filter", "spec", ...STYLE_FIELDS],
  add_query: ["op", "ref", "kind", ...QUERY_FIELDS],
  update_query: ["op", "id", ...QUERY_FIELDS],
  remove_query: ["op", "id"],
  remove_node: ["op", "id"],
  add_edge: ["op", "ref", "from", "to"],
  remove_edge: ["op", "id"],
  set_title: ["op", "title"],
  set_palette: ["op", "palette"],
};

const NODE_KINDS = new Set(["note", "query", "live", "filter", "source", "step", "table"]);
const PARAM_TYPES = new Set(["string", "number", "boolean"]);
const PARAM_NAME = /^[A-Za-z_]\w{0,127}$/;
const PATH_SEGMENT = /^[\w.~-]+$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** True when SQL text holds more than one statement: a `;` outside quotes and comments, other than a trailing one. */
export function severalStatements(sql: string): boolean {
  let quote: string | null = null;
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === "'" || c === '"' || c === "`") quote = c;
    else if (c === "-" && sql[i + 1] === "-") i = skipTo(sql, i, "\n");
    else if (c === "/" && sql[i + 1] === "*") i = skipTo(sql, i, "*/");
    else if (c === ";" && sql.slice(i + 1).trim() !== "") return true;
    i += 1;
  }
  return false;
}

function skipTo(s: string, from: number, end: string): number {
  const at = s.indexOf(end, from + 2);
  return at < 0 ? s.length : at + end.length - 1;
}

function validPath(path: string): boolean {
  const p = path.replace(/^\//, "");
  return p.length > 0 && p.length <= MAX_PATH && p.split("/").every((s) => PATH_PARAMETER.test(s) || (PATH_SEGMENT.test(s) && s !== "." && s !== ".."));
}

const PATH_PARAMETER = /^\{([A-Za-z_]\w{0,127})\}$/;
const ROWS_PATH = /^[A-Za-z0-9_-]{1,64}(\.[A-Za-z0-9_-]{1,64}){0,7}$/;

/** Names the path's `{name}` segments use. */
const pathParameters = (path: string | undefined) => (path ?? "").split("/").flatMap((s) => PATH_PARAMETER.exec(s)?.[1] ?? []);

/** Checks the operations of one patch against the board as it would be after the earlier ones. */
function dropUnset(next: BoardQuery, q: BoardQuery, noRows: boolean, noPaging: boolean, parameters: QueryParameter[] | undefined) {
  const paging = q.paging;
  const shadowed = !!paging && !!parameters?.some((p) => p.name === paging.page || p.name === paging.size);
  if (noRows || q.kind !== "HTTP_GET") delete next.rows;
  if (noPaging || next.connectionId !== ORGANIZATION_SCOPED || shadowed) delete next.paging;
  if (!next.paused) delete next.paused;
  if (next.title === "") delete next.title;
}

class Planner {
  readonly problems: Problem[] = [];
  readonly steps: Resolved[] = [];
  readonly refs = new Map<string, string>();
  private readonly nodes: Map<string, BoardNode>;
  private readonly edges: Map<string, BoardEdge>;
  private readonly queries: Map<string, BoardQuery>;
  /** Queries added by this patch, to check each ends up in a query node. */
  private readonly added = new Map<string, number>();
  private index = 0;
  private raw: Record<string, unknown> = {};

  constructor(
    doc: BoardDoc,
    private readonly newId: (prefix: string) => string,
    private readonly catalog: Catalog,
    private readonly floor: RefreshFloor | null,
  ) {
    this.nodes = new Map(Object.entries(doc.nodes));
    this.edges = new Map(Object.entries(doc.edges));
    this.queries = new Map(Object.entries(doc.queries));
  }

  private fail(code: string, message: string) {
    this.problems.push({ index: this.index, code, message });
  }

  private resolve(name: unknown): string {
    return typeof name === "string" ? (this.refs.get(name) ?? name) : "";
  }

  run(ops: unknown[]) {
    ops.forEach((raw, index) => {
      this.index = index;
      if (!isObj(raw) || typeof raw.op !== "string" || !FIELDS[raw.op]) {
        this.fail("invalid_op", `op must be one of ${Object.keys(FIELDS).join(", ")}.`);
        return;
      }
      this.raw = raw;
      const extra = Object.keys(raw).filter((k) => !FIELDS[raw.op as string].includes(k));
      if (extra.length) this.fail("unknown_field", `Unknown field(s) for ${raw.op}: ${extra.join(", ")}.`);
      this.step(raw.op);
    });
    for (const [id, index] of this.added) {
      if (this.queries.has(id) && ![...this.nodes.values()].some((n) => n.kind === "query" && n.queryId === id)) {
        this.problems.push({ index, code: "query_without_node", message: "Each query needs a node: add_node with kind \"query\" and this queryId." });
      }
    }
  }

  private step(op: string) {
    const before = this.problems.length;
    switch (op) {
      case "add_node":
        return this.addNode(before);
      case "update_node":
        return this.updateNode(before);
      case "remove_node":
        return this.removeNode();
      case "add_query":
        return this.addQuery(before);
      case "update_query":
        return this.updateQuery(before);
      case "remove_query":
        return this.removeQuery();
      case "add_edge":
        return this.addEdge(before);
      case "remove_edge":
        return this.removeEdge();
      case "set_palette":
        return this.setPalette();
      default:
        return this.setTitle();
    }
  }

  // ---- fields

  private coord(key: string, required: boolean): number | undefined {
    const v = this.raw[key];
    if (v === undefined) {
      if (required) this.fail("missing_field", `${key} is required.`);
      return undefined;
    }
    if (typeof v !== "number" || !Number.isFinite(v)) this.fail("invalid_number", `${key} must be a finite number.`);
    else if (Math.abs(v) > MAX_COORD) this.fail("out_of_range", `${key} must be within ±${MAX_COORD}.`);
    else return Math.round(v);
    return undefined;
  }

  private size(key: "w" | "h"): number | undefined {
    const v = this.raw[key];
    if (v === undefined) return undefined;
    const min = key === "w" ? MIN_W : MIN_H;
    if (typeof v !== "number" || !Number.isFinite(v)) this.fail("invalid_number", `${key} must be a finite number.`);
    else if (v < min) this.fail("too_small", `${key} must be at least ${min}.`);
    else if (v > MAX_SIZE) this.fail("too_large", `${key} must be at most ${MAX_SIZE}.`);
    else return Math.round(v);
    return undefined;
  }

  private text(required: boolean): string | undefined {
    const v = this.raw.text;
    if (v === undefined) {
      if (required) this.fail("missing_field", "text is required.");
      return undefined;
    }
    if (typeof v !== "string") this.fail("invalid_text", "text must be a string.");
    else if (v.length > MAX_TEXT) this.fail("text_too_long", `text must be at most ${MAX_TEXT} characters.`);
    else return v;
    return undefined;
  }

  /** The note style fields given in the operation. */
  private style(): Partial<NoteStyle> {
    const out: Partial<Record<keyof NoteStyle, string>> = {};
    for (const k of STYLE_FIELDS) {
      const v = this.raw[k];
      if (v === undefined) continue;
      if (typeof v !== "string" || !STYLE_VALUES[k].includes(v)) this.fail("invalid_style", `${k} must be one of ${STYLE_VALUES[k].join(", ")}.`);
      else out[k] = v;
    }
    return out as Partial<NoteStyle>;
  }

  private bool(key: string): boolean | undefined {
    const v = this.raw[key];
    if (v === undefined) return undefined;
    if (typeof v !== "boolean") this.fail("invalid_field", `${key} must be true or false.`);
    return typeof v === "boolean" ? v : undefined;
  }

  private ref(): string | undefined {
    const v = this.raw.ref;
    if (v === undefined) return undefined;
    if (typeof v !== "string" || !v || v.length > 64) this.fail("invalid_ref", "ref must be a string of 1 to 64 characters.");
    else if (this.refs.has(v) || this.nodes.has(v) || this.edges.has(v) || this.queries.has(v)) this.fail("duplicate_ref", `ref "${v}" is already used.`);
    else return v;
    return undefined;
  }

  private node(key: string): string | undefined {
    const v = this.raw[key];
    if (typeof v !== "string") {
      this.fail("missing_field", `${key} must be a node id or ref.`);
      return undefined;
    }
    const id = this.resolve(v);
    if (!this.nodes.has(id)) this.fail("unknown_node", `No node "${v}" on this board.`);
    else return id;
    return undefined;
  }

  private query(key: string): string | undefined {
    const v = this.raw[key];
    if (typeof v !== "string") {
      this.fail("missing_field", `${key} must be a query id or ref.`);
      return undefined;
    }
    const id = this.resolve(v);
    if (!this.queries.has(id)) this.fail("unknown_query", `No query "${v}" on this board. Add it with add_query first.`);
    else return id;
    return undefined;
  }

  private every(): number | undefined {
    const v = this.raw.everySeconds;
    if (v === undefined) return undefined;
    if (typeof v !== "number" || !Number.isInteger(v) || v < MIN_REFRESH_S || v > MAX_REFRESH_S) {
      this.fail("invalid_interval", `everySeconds must be an integer from ${MIN_REFRESH_S} to ${MAX_REFRESH_S}.`);
      return undefined;
    }
    if (this.floor && v < this.floor.seconds) {
      this.fail("plan_limit", `The ${this.floor.plan} plan of the active organization refreshes at most every ${this.floor.seconds} seconds (minRefreshSeconds); use everySeconds of ${this.floor.seconds} or more.`);
      return undefined;
    }
    return v;
  }

  private timeout(): number | undefined {
    const v = this.raw.timeoutSeconds;
    if (v === undefined) return undefined;
    if (typeof v !== "number" || !Number.isInteger(v) || v < MIN_TIMEOUT_S || v > MAX_TIMEOUT_S) {
      this.fail("invalid_timeout", `timeoutSeconds must be an integer from ${MIN_TIMEOUT_S} to ${MAX_TIMEOUT_S}.`);
      return undefined;
    }
    return v;
  }

  private view(current: LiveView | undefined): LiveView | undefined {
    const v = this.raw.view;
    if (!isObj(v) || Object.keys(v).some((k) => k !== "kind" && k !== "spec") || (v.spec !== undefined && !isObj(v.spec))) {
      this.fail("invalid_view", "view must be {kind, spec} with spec an object.");
      return undefined;
    }
    const kind = typeof v.kind === "string" ? v.kind : current?.kind;
    if (!kind || !kindOf(kind)) {
      this.fail("invalid_kind", `view.kind must be one of: ${KINDS.map((k) => k.id).join(", ")}.`);
      return undefined;
    }
    let base: Record<string, unknown> = {};
    if (current?.kind === kind) base = current.spec;
    else if (current) {
      const mapped = mapSpec(current.spec, kind);
      const known = new Set(keysOf(kindOf(kind)!));
      base = "spec" in mapped ? mapped.spec : Object.fromEntries(Object.entries(current.spec).filter(([k, x]) => known.has(k) && x !== null));
    }
    const r = parseSpec(kind, { ...base, ...(v.spec as Record<string, unknown> | undefined) });
    if ("problem" in r) {
      this.fail("invalid_spec", `view.spec for ${kind}: ${r.problem}`);
      return undefined;
    }
    return { kind, spec: r.spec };
  }

  private parameter(p: unknown, seen: Set<string>): QueryParameter | undefined {
    if (!isObj(p) || Object.keys(p).some((k) => !["name", "type", "required", "value"].includes(k))) {
      this.fail("invalid_parameter", "A parameter is {name, type, required?, value?}.");
      return undefined;
    }
    const { name, type, required, value } = p;
    if (typeof name !== "string" || !PARAM_NAME.test(name)) this.fail("invalid_parameter", "Parameter names match [A-Za-z_][A-Za-z0-9_]*.");
    else if (seen.has(name)) this.fail("duplicate_parameter", `"${name}" is declared twice.`);
    else if (typeof type !== "string" || !PARAM_TYPES.has(type)) this.fail("invalid_parameter", `"${name}" needs type string, number or boolean.`);
    else if (required !== undefined && typeof required !== "boolean") this.fail("invalid_parameter", `"${name}": required is true or false.`);
    else if (value !== undefined && typeof value !== type) this.fail("invalid_parameter", `The value of "${name}" must be a ${type}.`);
    else if (required && value === undefined) this.fail("missing_parameter", `"${name}" is required; give it a value.`);
    else {
      seen.add(name);
      return { name, type: type as ParameterType, ...(required ? { required: true } : {}), ...(value === undefined ? {} : { value: value as QueryParameter["value"] }) };
    }
    return undefined;
  }

  private parameters(): QueryParameter[] | undefined {
    const v = this.raw.parameters;
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.length > MAX_PARAMETERS) {
      this.fail("invalid_parameters", `parameters must be a list of at most ${MAX_PARAMETERS}.`);
      return undefined;
    }
    const seen = new Set<string>();
    const out = v.map((p) => this.parameter(p, seen));
    return out.every(Boolean) ? (out as QueryParameter[]) : undefined;
  }

  /** The connection's query kind, failing when it is not on this computer or runs no queries. */
  private connection(id: unknown): QueryKind | undefined {
    if (typeof id !== "string" || !this.catalog.has(id)) {
      this.fail("unknown_connection", `No connection "${String(id)}" on this computer. Call connection_list.`);
      return undefined;
    }
    const kind = this.catalog.get(id);
    if (!kind) this.fail("not_supported", "This connection type cannot run queries here yet.");
    return kind;
  }

  private queryText(kind: QueryKind, q: Partial<BoardQuery>): Pick<BoardQuery, "statement" | "path"> | undefined {
    const { statement, path } = this.raw;
    const wrong = takesStatement(kind) ? path : statement;
    if (wrong !== undefined) {
      this.fail("kind_mismatch", takesStatement(kind) ? `A ${kind} query takes statement, not path.` : "An HTTP_GET query takes path, not statement.");
      return undefined;
    }
    if (kind === "SQL") {
      const s = statement ?? q.statement;
      if (typeof s !== "string" || !s.trim() || s.length > MAX_STATEMENT) this.fail("invalid_statement", `statement must be one SQL statement of 1 to ${MAX_STATEMENT} characters.`);
      else if (severalStatements(s)) this.fail("multiple_statements", "statement must be a single statement.");
      else return { statement: s.trim() };
      return undefined;
    }
    if (takesStatement(kind)) {
      const s = statement ?? q.statement;
      if (typeof s !== "string" || !s.trim() || s.length > MAX_STATEMENT) this.fail("invalid_statement", `statement must be one ${kind} query of 1 to ${MAX_STATEMENT} characters.`);
      else return { statement: s.trim() };
      return undefined;
    }
    const p = path ?? q.path;
    if (typeof p !== "string" || !validPath(p)) this.fail("invalid_path", "path is relative, such as rpc/trips_by_day: letters, digits, _ . ~ - and /, or a whole segment {parameter}; no .., ? or #.");
    else return { path: p.replace(/^\//, "") };
    return undefined;
  }

  /** ODATA, SOQL and ODOO queries carry their values in the statement. */
  private checkNoParameters(kind: QueryKind | undefined, parameters: QueryParameter[]) {
    if (kind && kind !== "SQL" && kind !== "HTTP_GET" && parameters.length) this.fail("invalid_parameters", `A ${kind} query takes no parameters; write the values in the statement.`);
  }

  /** `{name}` segments must name declared string or number parameters. */
  private checkPathParameters(q: Pick<BoardQuery, "kind" | "path" | "parameters">) {
    if (q.kind !== "HTTP_GET") return;
    for (const name of pathParameters(q.path)) {
      const p = q.parameters.find((x) => x.name === name);
      if (!p || p.type === "boolean") this.fail("missing_parameter", `The path uses {${name}}: declare a string or number parameter "${name}".`);
    }
  }

  private queryRows(kind: QueryKind | undefined): { rows?: string } | null | undefined {
    const { rows } = this.raw;
    if (rows === undefined) return undefined;
    if (rows === null) return null;
    if (kind !== "HTTP_GET" || typeof rows !== "string" || !ROWS_PATH.test(rows)) {
      this.fail("invalid_rows", "rows is HTTP_GET only: a dot path such as data or data.items, 1 to 8 keys of letters, digits, _ or -.");
      return undefined;
    }
    return { rows };
  }

  /** `paging` of an HTTP_GET on the ModularIoT connection; null clears it. */
  private queryPaging(kind: QueryKind | undefined, connectionId: string, parameters: BoardQuery["parameters"]): { paging?: QueryPaging } | null | undefined {
    const { paging } = this.raw;
    if (paging === undefined) return undefined;
    if (paging === null) return null;
    const p = paging as Partial<QueryPaging> & Record<string, unknown>;
    const name = (v: unknown) => typeof v === "string" && PARAM_NAME.test(v) && !parameters.some((x) => x.name === v);
    const ok =
      kind === "HTTP_GET" &&
      connectionId === ORGANIZATION_SCOPED &&
      typeof p === "object" &&
      Object.keys(p).every((k) => ["page", "size", "pageSize", "first"].includes(k)) &&
      name(p.page) &&
      name(p.size) &&
      p.page !== p.size &&
      Number.isInteger(p.pageSize) &&
      p.pageSize! >= 1 &&
      p.pageSize! <= 5000 &&
      (p.first === undefined || p.first === 0 || p.first === 1);
    if (!ok) {
      this.fail("invalid_paging", "paging is for HTTP_GET on modulariot: { page, size, pageSize (1 to 5000), first? (0 or 1) }, with page and size two query parameter names the query does not declare.");
      return undefined;
    }
    return { paging: { page: p.page!, size: p.size!, pageSize: p.pageSize!, ...(p.first === undefined ? {} : { first: p.first }) } };
  }

  private queryExtras(): Partial<Pick<BoardQuery, "title" | "paused">> | undefined {
    const { title } = this.raw;
    if (title !== undefined && (typeof title !== "string" || title.trim().length > MAX_TITLE)) {
      this.fail("invalid_title", `title must be a string of at most ${MAX_TITLE} characters.`);
      return undefined;
    }
    const paused = this.bool("paused");
    return { ...(typeof title === "string" ? { title: title.trim() } : {}), ...(paused === undefined ? {} : { paused }) };
  }

  // ---- operations

  private addNode(before: number) {
    const kind = this.raw.kind ?? "note";
    if (typeof kind !== "string" || !NODE_KINDS.has(kind)) {
      this.fail("invalid_kind", 'kind must be "note", "query", "live", "filter", "source", "step" or "table".');
      return;
    }
    const name = this.ref();
    const x = this.coord("x", true);
    const y = this.coord("y", true);
    const node = this.nodeOfKind(kind);
    if (this.problems.length > before || !node) return;
    const id = this.newId("n");
    const full = { id, x: x!, y: y!, ...node } as Omit<BoardNode, "z">;
    this.nodes.set(id, { ...full, z: 0 });
    if (name) this.refs.set(name, id);
    this.steps.push({ op: "add_node", node: full });
  }

  private refuse(keys: string[], why: string) {
    const given = keys.filter((k) => this.raw[k] !== undefined);
    if (given.length) this.fail("unknown_field", `${given.join(", ")}: ${why}`);
  }

  /** `filter` of the operation over `base`: `conditions` and `text` each replace the current ones when given. */
  private filter(base: FilterSpec): FilterSpec | undefined {
    const f = this.raw.filter;
    if (f === undefined) return base;
    if (!isObj(f) || Object.keys(f).some((k) => k !== "conditions" && k !== "text")) {
      this.fail("invalid_filter", "filter must be {conditions?, text?}.");
      return undefined;
    }
    const r = filterSpecSchema.safeParse({ ...base, ...f });
    if (!r.success) {
      const issues = r.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ");
      this.fail("invalid_filter", `filter: ${issues}`);
      return undefined;
    }
    return r.data;
  }

  /** Names of the planned board's prep nodes, but `except`'s. */
  private prepNames(except?: string): Set<string> {
    return new Set([...this.nodes.values()].filter((n) => isPrepNode(n) && n.id !== except).map(prepName));
  }

  /** The operation's `spec` over `base`: each field given replaces the current one, null removes it. */
  private prepSpec(kind: PrepKind, base: Record<string, unknown>, self?: string): PrepSpec | undefined {
    const given = this.raw.spec;
    if (!isObj(given)) {
      this.fail("invalid_spec", `spec must be an object: the ${kind} spec (see board_reference).`);
      return undefined;
    }
    const next: Record<string, unknown> = { ...base, ...given };
    for (const [k, v] of Object.entries(next)) if (v === null) delete next[k];
    const name = next.name;
    if (typeof name !== "string" || !NAME.test(name)) {
      this.fail("bad_name", `spec.name must match ^[a-z][a-z0-9_]{0,62}$, such as viajes_limpios; got ${JSON.stringify(name ?? null)}.`);
      return undefined;
    }
    if (this.prepNames(self).has(name)) {
      this.fail("duplicate_name", `Another prep node of this board is named "${name}".`);
      return undefined;
    }
    const r = parsePrepSpec(kind, next);
    if ("problem" in r) {
      this.fail("invalid_spec", `spec for ${kind}: ${r.problem}`);
      return undefined;
    }
    return r.spec;
  }

  private nodeOfKind(kind: string): NewNode | undefined {
    if (kind !== "live") this.refuse(["palette"], "only live nodes have a palette.");
    if (isPrepKind(kind)) return this.newPrepNode(kind);
    this.refuse(["spec"], "only source, step and table nodes take a spec.");
    if (kind === "filter") return this.newFilterNode();
    if (kind === "note") return this.newNoteNode();
    if (kind === "live") return this.newLiveNode();
    this.refuse(["text", "view", "filter", ...STYLE_FIELDS], "a query node shows its query.");
    const queryId = this.query("queryId");
    if (queryId && [...this.nodes.values()].some((n) => n.kind === "query" && n.queryId === queryId)) {
      this.fail("query_in_use", "Another query node holds this query; add a query of its own.");
      return undefined;
    }
    const expanded = this.bool("expanded") ?? false;
    if (!expanded) this.refuse(["w", "h"], "a folded query node has a fixed size.");
    const size = expanded ? { w: this.size("w") ?? OPEN.w, h: this.size("h") ?? OPEN.h } : PILL;
    return queryId ? { kind, ...size, spec: { expanded }, queryId } : undefined;
  }

  private newPrepNode(kind: PrepKind): NewNode | undefined {
    this.refuse(["text", "queryId", "view", "filter", ...STYLE_FIELDS], `a ${kind} node takes its spec.`);
    if (this.raw.spec === undefined) {
      this.fail("missing_field", `spec is required for a ${kind} node.`);
      return undefined;
    }
    const spec = this.prepSpec(kind, {});
    const expanded = this.bool("expanded") ?? false;
    if (!expanded) this.refuse(["w", "h"], `a folded ${kind} node has a fixed size.`);
    const size = expanded ? { w: this.size("w") ?? SHEET.w, h: this.size("h") ?? SHEET.h } : PREP_SIZE[kind];
    return spec && { kind, ...size, spec: { ...spec, expanded } };
  }

  private newFilterNode(): NewNode | undefined {
    this.refuse(["text", "queryId", "view", "expanded", ...STYLE_FIELDS], "a filter node takes rows through an edge from a query or filter node.");
    const spec = this.filter({ conditions: [], text: "" });
    return spec && { kind: "filter", w: this.size("w") ?? FILTER_SIZE.w, h: this.size("h") ?? FILTER_SIZE.h, spec };
  }

  private newNoteNode(): NewNode {
    this.refuse(["queryId", "view", "expanded", "filter"], "only for query, live and filter nodes.");
    const t = this.text(true);
    const style = Object.fromEntries(Object.entries(this.style()).filter(([k, v]) => DEFAULT_STYLE[k as keyof NoteStyle] !== v));
    return { kind: "note", w: this.size("w") ?? NOTE_W, h: this.size("h") ?? NOTE_H, spec: { text: t ?? "", ...style } };
  }

  private newLiveNode(): NewNode | undefined {
    this.refuse(["text", "queryId", "expanded", "filter", ...STYLE_FIELDS], "a live node shows the query node an edge connects it to.");
    const view = this.view(undefined);
    const def = view ? kindOf(view.kind)!.size : { w: NOTE_W, h: NOTE_H };
    const palette = this.palette();
    return view && { kind: "live", w: this.size("w") ?? def.w, h: this.size("h") ?? def.h, spec: palette ? { palette } : {}, view };
  }

  private updateNode(before: number) {
    const id = this.node("id");
    const n = id ? this.nodes.get(id) : undefined;
    const fields = this.placement();
    if (n) this.refuseFieldsOf(n, fields);
    const expanded = this.bool("expanded");
    if (n && isFoldable(n) && !(expanded ?? isExpanded(n))) this.refuse(["w", "h"], `a folded ${n.kind} node has a fixed size.`);
    const t = this.text(false);
    const style = this.style();
    if (this.problems.length > before || !n) return;
    const styled = Object.keys(style).length > 0;
    if (!Object.keys(fields).length && t === undefined && expanded === undefined && !styled) {
      this.fail("nothing_to_update", "Give at least one of x, y, w, h, text, view, palette, filter, spec, expanded, background, font, size, align.");
      return;
    }
    const { filter, prep, palette: _, ...rect } = fields;
    this.nodes.set(n.id, { ...n, ...rect, ...(filter ? { spec: filter } : {}), ...(prep ? { spec: { ...boardFields(n.spec), ...prep } } : {}) });
    this.steps.push({ op: "update_node", id: n.id, fields, text: t, expanded, ...(styled ? { style } : {}) });
  }

  /** x, y, w and h given in the operation. */
  private placement(): NodeFields {
    const fields: NodeFields = {};
    for (const k of ["x", "y"] as const) {
      const v = this.coord(k, false);
      if (v !== undefined) fields[k] = v;
    }
    for (const k of ["w", "h"] as const) {
      const v = this.size(k);
      if (v !== undefined) fields[k] = v;
    }
    return fields;
  }

  /** Refuses the fields this kind of node does not have, and reads the view of a live node into `fields`. */
  private refuseFieldsOf(n: BoardNode, fields: NodeFields) {
    if (!isLive(n)) this.refuse(["view", "palette"], "only live nodes have a view and a palette.");
    else {
      if (this.raw.view !== undefined) fields.view = this.view(n.view);
      if (this.raw.palette !== undefined) fields.palette = this.palette();
    }
    if (n.kind !== "filter") this.refuse(["filter"], "only filter nodes have conditions.");
    else if (this.raw.filter !== undefined) fields.filter = this.filter(filterSpecOf(n));
    if (!isFoldable(n)) this.refuse(["expanded"], "only query, source, step and table nodes fold.");
    if (!isPrepNode(n)) this.refuse(["spec"], "only source, step and table nodes take a spec.");
    else if (this.raw.spec !== undefined) fields.prep = this.prepSpec(n.kind, specFields(n.spec), n.id);
    if (n.kind !== "note") this.refuse(["text", ...STYLE_FIELDS], "only notes have text and a style.");
  }

  private removeNode() {
    const id = this.node("id");
    if (!id) return;
    this.nodes.delete(id);
    for (const [eid, e] of this.edges) if (e.from === id || e.to === id) this.edges.delete(eid);
    this.steps.push({ op: "remove_node", id });
  }

  private addQuery(before: number) {
    const name = this.ref();
    const kind = this.connection(this.raw.connectionId);
    if (kind && this.raw.kind !== undefined && this.raw.kind !== kind) {
      this.fail("kind_mismatch", `This connection runs ${kind} queries.`);
      return;
    }
    const text = kind ? this.queryText(kind, {}) : undefined;
    const parameters = this.parameters() ?? [];
    const seconds = this.every() ?? Math.max(DEFAULT_REFRESH_S, this.floor?.seconds ?? 0);
    const timeout = this.timeout();
    const extras = this.queryExtras();
    const rows = this.queryRows(kind);
    const paging = this.queryPaging(kind, this.raw.connectionId as string, parameters);
    if (kind && text) this.checkPathParameters({ kind, path: text.path, parameters });
    this.checkNoParameters(kind, parameters);
    if (this.problems.length > before || !kind || !text) return;
    const id = this.newId("q");
    const refresh = { everySeconds: seconds, ...(timeout === undefined ? {} : { timeoutSeconds: timeout }) };
    const query: BoardQuery = { connectionId: this.raw.connectionId as string, kind, ...text, ...rows, ...paging, parameters, refresh, ...extras };
    if (!query.paused) delete query.paused;
    this.queries.set(id, query);
    this.added.set(id, this.index);
    if (name) this.refs.set(name, id);
    this.steps.push({ op: "add_query", id, query });
  }

  private updateQuery(before: number) {
    const id = this.query("id");
    const q = id ? this.queries.get(id) : undefined;
    if (!q) return;
    const moving = this.raw.connectionId !== undefined;
    const kind = moving ? this.connection(this.raw.connectionId) : q.kind;
    if (moving && kind && kind !== q.kind) {
      this.fail("kind_mismatch", `The query is ${q.kind}; that connection runs ${kind} queries.`);
      return;
    }
    const touchesText = this.raw.statement !== undefined || this.raw.path !== undefined;
    const text = touchesText && kind ? this.queryText(kind, q) : undefined;
    const parameters = this.parameters();
    const seconds = this.every();
    const timeout = this.timeout();
    const extras = this.queryExtras();
    const rows = this.queryRows(kind);
    const paging = this.queryPaging(kind, (this.raw.connectionId as string | undefined) ?? q.connectionId, parameters ?? q.parameters);
    this.checkPathParameters({ kind: q.kind, path: text?.path ?? q.path, parameters: parameters ?? q.parameters });
    this.checkNoParameters(kind, parameters ?? q.parameters);
    if (this.problems.length > before) return;
    if (!QUERY_FIELDS.some((k) => this.raw[k] !== undefined)) {
      this.fail("nothing_to_update", `Give at least one of ${QUERY_FIELDS.join(", ")}.`);
      return;
    }
    const next: BoardQuery = {
      ...q,
      ...(moving ? { connectionId: this.raw.connectionId as string } : {}),
      ...text,
      ...(parameters ? { parameters } : {}),
      refresh: { ...q.refresh, ...(seconds === undefined ? {} : { everySeconds: seconds }), ...(timeout === undefined ? {} : { timeoutSeconds: timeout }) },
      ...extras,
      ...rows,
      ...paging,
    };
    dropUnset(next, q, rows === null, paging === null, parameters);
    this.queries.set(id!, next);
    this.steps.push({ op: "update_query", id: id!, query: next });
  }

  private removeQuery() {
    const id = this.query("id");
    if (!id) return;
    const holder = [...this.nodes.values()].find((n) => n.kind === "query" && n.queryId === id);
    if (holder) {
      this.fail("query_in_use", `Query node ${holder.id} holds this query; remove the node instead.`);
      return;
    }
    this.queries.delete(id);
    this.steps.push({ op: "remove_query", id });
  }

  private addEdge(before: number) {
    const name = this.ref();
    const from = this.node("from");
    const to = this.node("to");
    if (this.problems.length > before) return;
    if (from === to) {
      this.fail("self_edge", "An edge cannot connect a node to itself.");
      return;
    }
    for (const e of this.edges.values()) {
      if ((e.from === from && e.to === to) || (e.from === to && e.to === from)) {
        this.fail("duplicate_edge", `These nodes are already connected by edge "${e.id}".`);
        return;
      }
    }
    if (!this.prepEdge(this.nodes.get(from!)!, this.nodes.get(to!)!)) return;
    const edge = { id: this.newId("e"), from: from!, to: to! };
    this.edges.set(edge.id, edge);
    this.dropOtherSources(edge);
    if (name) this.refs.set(name, edge.id);
    this.steps.push({ op: "add_edge", edge });
  }

  /** The structural rules of prep nodes for a new edge `a` -> `b`; false after a problem. */
  private prepEdge(a: BoardNode, b: BoardNode): boolean {
    if (!isPrepNode(a) && !isPrepNode(b)) return true;
    const fail = (code: string, message: string) => {
      this.fail(code, message);
      return false;
    };
    if (isTableNode(a) && isPrepNode(b)) return fail("table_has_output", `Table "${prepName(a)}" is the end of a preparation; boards read it through a query on the project connection.`);
    if (isSourceNode(b) && !this.sourceTakes(a, b)) return false;
    if (isTableNode(b) && isPrepNode(a)) {
      const other = [...this.edges.values()].find((e) => e.to === b.id && isPrepNode(this.nodes.get(e.from)));
      if (other) return fail("table_one_input", `Table "${prepName(b)}" already takes node ${other.from}; a table has exactly one input.`);
    }
    if (isPrepNode(a) && isPrepNode(b) && this.reaches(b.id, a.id)) return fail("cycle", `An edge from "${prepName(a)}" to "${prepName(b)}" would close a cycle.`);
    return true;
  }

  private sourceTakes(a: BoardNode, b: SourceNode): boolean {
    if (isPrepNode(a)) {
      this.fail("source_has_input", `Source "${prepName(b)}" takes no input from prep nodes; its rows come from a file or a query node.`);
      return false;
    }
    const origin = (b.spec.origin as { type?: unknown } | undefined)?.type;
    if (a.kind === "query" && origin !== "query") {
      this.fail("source_has_input", `Source "${prepName(b)}" reads a file; give it origin {"type": "query"} to read a query node.`);
      return false;
    }
    return true;
  }

  /** True when prep edges lead from `from` to `to`. */
  private reaches(from: string, to: string): boolean {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length) {
      const id = stack.pop()!;
      if (id === to) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      for (const e of this.edges.values()) if (e.from === id && isPrepNode(this.nodes.get(e.to))) stack.push(e.to);
    }
    return false;
  }

  /** Runs `keepOneSource` on the planned board: a view or filter keeps only the input of its newest edge. */
  private dropOtherSources(edge: BoardEdge) {
    const board = { nodes: Object.fromEntries(this.nodes), edges: Object.fromEntries(this.edges) } as BoardDoc;
    keepOneSource(board, edge.id);
    for (const id of this.edges.keys()) if (!board.edges[id]) this.edges.delete(id);
  }

  private removeEdge() {
    const id = this.resolve(this.raw.id);
    if (!this.edges.has(id)) {
      this.fail("unknown_edge", `No edge "${String(this.raw.id)}" on this board.`);
      return;
    }
    this.edges.delete(id);
    this.steps.push({ op: "remove_edge", id });
  }

  /** The palette an operation names: an id, null for the one the level above gives, undefined when absent or wrong. */
  private palette(): string | null | undefined {
    const v = this.raw.palette;
    if (v === undefined || v === null) return v;
    if (typeof v === "string" && PALETTES.some((p) => p.id === v)) return v;
    this.fail("invalid_palette", `palette must be null or one of: ${PALETTES.map((p) => p.id).join(", ")}.`);
    return undefined;
  }

  private setPalette() {
    const palette = this.palette();
    if (palette !== undefined) this.steps.push({ op: "set_palette", palette });
    else if (this.raw.palette === undefined) this.fail("invalid_palette", "set_palette takes palette: an id, or null for the project's.");
  }

  private setTitle() {
    const title = typeof this.raw.title === "string" ? this.raw.title.trim() : "";
    if (!title || title.length > MAX_TITLE) {
      this.fail("invalid_title", `title must be 1 to ${MAX_TITLE} characters.`);
      return;
    }
    this.steps.push({ op: "set_title", title });
  }
}

/**
 * Checks every operation against the board as it would be after the earlier
 * ones, assigning ids to new nodes, edges and queries. Returns all problems,
 * or a plan that `applyPlan` can run without further checks.
 */
export function planPatch(
  doc: BoardDoc,
  ops: unknown,
  newId: (prefix: string) => string = defaultNewId,
  catalog: Catalog = new Map(),
  floor: RefreshFloor | null = null,
): { problems: Problem[] } | { plan: Plan } {
  if (!Array.isArray(ops) || ops.length === 0) {
    return { problems: [{ index: -1, code: "empty_patch", message: "ops must be a non-empty array." }] };
  }
  if (ops.length > MAX_OPS) {
    return { problems: [{ index: -1, code: "too_many_ops", message: `At most ${MAX_OPS} operations per patch.` }] };
  }
  const p = new Planner(doc, newId, catalog, floor);
  p.run(ops);
  if (p.problems.length) return { problems: p.problems };
  return { plan: { steps: p.steps, created: Object.fromEntries(p.refs) } };
}

function updateNode(draft: BoardDoc, s: Extract<Resolved, { op: "update_node" }>) {
  const n = draft.nodes[s.id];
  if (s.expanded !== undefined) setExpanded(n, s.expanded);
  const { filter, prep, palette, ...rect } = s.fields;
  Object.assign(n, rect);
  if (prep) n.spec = { ...boardFields(n.spec), ...structuredClone(prep) };
  if (palette) n.spec.palette = palette;
  else if (palette === null) delete n.spec.palette;
  if (filter) n.spec = structuredClone(filter) as unknown as Record<string, unknown>;
  if (s.text !== undefined) n.spec.text = s.text;
  for (const [k, v] of Object.entries(s.style ?? {})) {
    if (DEFAULT_STYLE[k as keyof NoteStyle] === v) delete n.spec[k];
    else n.spec[k] = v;
  }
}

function applyStep(draft: BoardDoc, s: Resolved, nextZ: () => number) {
  switch (s.op) {
    case "add_node":
      draft.nodes[s.node.id] = { ...s.node, z: nextZ() };
      break;
    case "update_node":
      updateNode(draft, s);
      break;
    case "remove_node":
      delete draft.nodes[s.id];
      for (const [edgeId, e] of Object.entries(draft.edges)) if (e.from === s.id || e.to === s.id) delete draft.edges[edgeId];
      break;
    case "add_edge":
      draft.edges[s.edge.id] = s.edge;
      keepOneSource(draft, s.edge.id);
      break;
    case "remove_edge":
      delete draft.edges[s.id];
      break;
    case "add_query":
    case "update_query":
      draft.queries[s.id] = s.query;
      break;
    case "remove_query":
      delete draft.queries[s.id];
      break;
    case "set_title":
      draft.title = s.title;
      break;
    case "set_palette":
      if (s.palette) draft.palette = s.palette;
      else delete draft.palette;
      break;
  }
}

export function applyPlan(draft: BoardDoc, plan: Plan) {
  let z = topZ(draft);
  for (const s of plan.steps) applyStep(draft, s, () => ++z);
  dropUnusedQueries(draft);
}

/** Ids of the nodes a plan adds or changes, for the camera and the agent marker. */
export function touchedNodes(plan: Plan, doc?: BoardDoc): string[] {
  const out: string[] = [];
  for (const s of plan.steps) {
    if (s.op === "add_node") out.push(s.node.id);
    else if (s.op === "update_node") out.push(s.id);
    else if (s.op === "add_edge") out.push(s.edge.from, s.edge.to);
    else if (s.op === "update_query" && doc) {
      const holder = queryNodeOf(doc, s.id);
      if (holder) out.push(holder.id);
    }
  }
  return [...new Set(out)].filter((id) => !doc || !!doc.nodes[id]);
}

/** Node and edge ids in the order the plan's operations name them; a query counts as the node that holds it. */
export function planOrder(plan: Plan, doc: BoardDoc): string[] {
  const out: string[] = [];
  for (const s of plan.steps) {
    if (s.op === "add_node") out.push(s.node.id);
    else if (s.op === "update_node" || s.op === "remove_node" || s.op === "remove_edge") out.push(s.id);
    else if (s.op === "add_edge") out.push(s.edge.id);
    else if (s.op === "add_query" || s.op === "update_query") {
      const holder = queryNodeOf(doc, s.id);
      if (holder) out.push(holder.id);
    }
  }
  return [...new Set(out)];
}

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (isObj(v)) {
    return `{${Object.entries(v)
      .sort(([a], [b]) => {
        if (a === b) return 0;
        return a < b ? -1 : 1;
      })
      .map(([key, value]) => `${JSON.stringify(key)}:${stable(value)}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/** Content hash of the parts an agent can see and change; independent of key order and save time. */
export function revision(doc: BoardDoc): string {
  const s = stable({ title: doc.title, nodes: doc.nodes, edges: doc.edges, frames: doc.frames, queries: doc.queries, ...(doc.palette ? { palette: doc.palette } : {}) });
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `r${(h2 >>> 0).toString(16).padStart(8, "0")}${(h1 >>> 0).toString(16).padStart(8, "0")}`;
}

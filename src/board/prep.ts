import { z } from "zod";
import { newId, type BoardDoc, type BoardNode } from "./document";

export const PREP_KINDS = ["source", "step", "table"] as const;
export type PrepKind = (typeof PREP_KINDS)[number];

export const NAME = /^[a-z][a-z0-9_]{0,62}$/;
export const MAX_SAYS = 200;
export const MAX_CODE = 100_000;
export const MAX_EXAMPLE_ROWS = 50;
const MAX_COLUMNS = 500;
const MAX_CHECKS = 50;

export const COLUMN_TYPES = ["text", "number", "integer", "date", "datetime", "boolean"] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];

const name = z.string().regex(NAME, "must match ^[a-z][a-z0-9_]{0,62}$");
const title = z.string().trim().max(200);
const column = z.string().min(1).max(200);
const columns = z.array(column).min(1).max(MAX_COLUMNS);

export const checkSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("unique"), columns }),
  z.strictObject({ type: z.literal("complete"), columns }),
  z.strictObject({ type: z.literal("condition"), sql: z.string().trim().min(1).max(10_000), says: z.string().trim().min(1).max(MAX_SAYS) }),
]);
const checks = z.array(checkSchema).max(MAX_CHECKS).optional();

export const sourceSpecSchema = z
  .strictObject({
    name,
    title,
    origin: z.discriminatedUnion("type", [
      z.strictObject({
        type: z.literal("file"),
        sheet: z.string().max(200).optional(),
        headerRow: z.int().min(0).max(1000).optional(),
        delimiter: z.string().min(1).max(4).optional(),
        encoding: z.string().min(1).max(40).optional(),
      }),
      z.strictObject({ type: z.literal("query") }),
    ]),
    expects: z
      .strictObject({
        columns: z.array(z.strictObject({ name: column, type: z.enum(COLUMN_TYPES) })).min(1).max(MAX_COLUMNS),
        note: z.string().max(1000).optional(),
      })
      .optional(),
    example: z.strictObject({ rows: z.array(z.array(z.unknown())).max(MAX_EXAMPLE_ROWS) }).optional(),
  })
  .superRefine((s, ctx) => {
    if (!s.example) return;
    const width = s.expects?.columns.length;
    if (width === undefined) ctx.addIssue({ code: "custom", path: ["example"], message: "needs expects.columns" });
    else if (s.example.rows.some((r) => r.length !== width)) ctx.addIssue({ code: "custom", path: ["example", "rows"], message: `every row has ${width} values, one per expected column` });
  });

export const stepSpecSchema = z.strictObject({
  name,
  title,
  technique: z.enum(["clean", "join", "stack", "group", "compute", "filter", "reshape", "map", "program"]),
  says: z.string().trim().max(MAX_SAYS),
  language: z.enum(["sql", "python"]),
  code: z.string().max(MAX_CODE),
  main: name.optional(),
  key: columns.optional(),
  checks,
});

export const tableSpecSchema = z.strictObject({
  name,
  title: title.optional(),
  description: z.string().trim().max(2000),
  columns: z.record(column, z.string().max(1000)).optional(),
  checks,
});

export type Check = z.output<typeof checkSchema>;
export type SourceSpec = z.output<typeof sourceSpecSchema>;
export type StepSpec = z.output<typeof stepSpecSchema>;
export type TableSpec = z.output<typeof tableSpecSchema>;
export type PrepSpec = SourceSpec | StepSpec | TableSpec;

export type SourceNode = BoardNode & { kind: "source" };
export type StepNode = BoardNode & { kind: "step" };
export type TableNode = BoardNode & { kind: "table" };
export type PrepNode = SourceNode | StepNode | TableNode;

export const isPrepKind = (k: unknown): k is PrepKind => (PREP_KINDS as readonly unknown[]).includes(k);
export const isPrepNode = (n: BoardNode | undefined): n is PrepNode => !!n && isPrepKind(n.kind);
export const isSourceNode = (n: BoardNode | undefined): n is SourceNode => !!n && n.kind === "source";
export const isStepNode = (n: BoardNode | undefined): n is StepNode => !!n && n.kind === "step";
export const isTableNode = (n: BoardNode | undefined): n is TableNode => !!n && n.kind === "table";

/** The kind's word in the app. */
export const PREP_LABEL: Record<PrepKind, string> = { source: "Fuente", step: "Paso", table: "Tabla" };

const SCHEMAS = { source: sourceSpecSchema, step: stepSpecSchema, table: tableSpecSchema } as const;

/** Folded sizes; open, every prep node is a sheet of SHEET size. */
export const PREP_SIZE: Record<PrepKind, { w: number; h: number }> = {
  source: { w: 300, h: 104 },
  step: { w: 320, h: 132 },
  table: { w: 300, h: 150 },
};
export const SHEET = { w: 860, h: 520 };

/** Keys of a prep node's spec that belong to the board (open or folded), not to the recipe. */
const BOARD_KEYS = new Set(["expanded", "openSize"]);

/** The recipe part of a node's spec. */
export function specFields(spec: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(spec).filter(([k]) => !BOARD_KEYS.has(k)));
}

/** The board part of a node's spec. */
export function boardFields(spec: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(spec).filter(([k]) => BOARD_KEYS.has(k)));
}

/** `raw` checked as the spec of `kind`, or the first problems as text. */
export function parsePrepSpec(kind: PrepKind, raw: unknown): { spec: PrepSpec } | { problem: string } {
  const r = SCHEMAS[kind].safeParse(raw);
  if (r.success) return { spec: r.data };
  return { problem: r.error.issues.map((i) => `${i.path.join(".") || "spec"} ${i.message}`).join("; ") };
}

const parsed = new WeakMap<object, PrepSpec | null>();

/** The node's spec when it parses, else null. */
export function prepSpecOf(n: SourceNode): SourceSpec | null;
export function prepSpecOf(n: StepNode): StepSpec | null;
export function prepSpecOf(n: TableNode): TableSpec | null;
export function prepSpecOf(n: PrepNode): PrepSpec | null;
export function prepSpecOf(n: PrepNode): PrepSpec | null {
  let s = parsed.get(n.spec);
  if (s === undefined) {
    const r = parsePrepSpec(n.kind, specFields(n.spec));
    s = "spec" in r ? r.spec : null;
    parsed.set(n.spec, s);
  }
  return s;
}

/** The node's name, also when the rest of its spec does not parse. */
export const prepName = (n: BoardNode): string => (typeof n.spec.name === "string" ? n.spec.name : "");

/** `base` when no name in `taken` has it, else `base_2`, `base_3`…, cut to fit the name rule. */
export function uniqueName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) {
    const tail = `_${i}`;
    const name = base.slice(0, 63 - tail.length) + tail;
    if (!taken.has(name)) return name;
  }
}

/** A folded prep node at (x, y). */
export function prepNode(kind: PrepKind, spec: PrepSpec, x: number, y: number, z: number): PrepNode {
  const size = PREP_SIZE[kind];
  return { id: newId("n"), kind, x: Math.round(x), y: Math.round(y), w: size.w, h: size.h, z, spec: { ...structuredClone(spec), expanded: false } } as PrepNode;
}

/** The spec of a prep node added by hand, with a name no node in `taken` has. */
export function defaultPrepSpec(kind: PrepKind, taken: ReadonlySet<string>): PrepSpec {
  if (kind === "source") return { name: uniqueName("fuente", taken), title: "Nueva fuente", origin: { type: "file" } };
  if (kind === "step") return { name: uniqueName("paso", taken), title: "Nuevo paso", technique: "clean", says: "", language: "sql", code: "" };
  return { name: uniqueName("tabla", taken), description: "" };
}

const inputs = new WeakMap<BoardDoc, Map<string, string[]>>();

/** Prep node id -> ids of the prep nodes with an edge into it. */
export function prepInputs(doc: BoardDoc): Map<string, string[]> {
  let m = inputs.get(doc);
  if (m) return m;
  m = new Map();
  for (const e of Object.values(doc.edges)) {
    if (!isPrepNode(doc.nodes[e.from]) || !isPrepNode(doc.nodes[e.to])) continue;
    const list = m.get(e.to);
    if (list) list.push(e.from);
    else m.set(e.to, [e.from]);
  }
  inputs.set(doc, m);
  return m;
}

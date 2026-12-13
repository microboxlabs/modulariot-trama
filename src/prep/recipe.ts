// The recipe of a board: its prep nodes, their inputs from edges and the queries of query sources.
import { isQueryNode, queryText, type BoardDoc } from "../board/document";
import { isPrepNode, isSourceNode, isTableNode, NAME, parsePrepSpec, prepName, specFields, type PrepNode, type PrepSpec, type SourceSpec, type StepSpec } from "../board/prep";
import type { Recipe, RecipeNode, RecipeQuery } from "./types";

export interface RecipeProblem {
  node: string;
  code: string;
  message: string;
}

/** A table another board of the project publishes. */
export interface PublishedTable {
  name: string;
  board: string;
}

/** Ids in a cycle of `edges` (Tarjan's strongly connected components). */
function cycles(ids: readonly string[], edges: ReadonlyMap<string, string[]>): Set<string> {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const out = new Set<string>();
  let next = 0;
  const visit = (v: string) => {
    index.set(v, next);
    low.set(v, next++);
    stack.push(v);
    for (const w of edges.get(v) ?? []) {
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (stack.includes(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!));
    }
    if (low.get(v) !== index.get(v)) return;
    const part: string[] = [];
    let w: string;
    do {
      w = stack.pop()!;
      part.push(w);
    } while (w !== v);
    if (part.length > 1 || edges.get(v)?.includes(v)) part.forEach((id) => out.add(id));
  };
  for (const id of ids) if (!index.has(id)) visit(id);
  return out;
}

/** `ids` with every node after its inputs, ties in the given order; nodes in cycles last. */
function runOrder(ids: readonly string[], inputs: ReadonlyMap<string, string[]>): string[] {
  const done = new Set<string>();
  const out: string[] = [];
  let progress = true;
  while (progress) {
    progress = false;
    for (const id of ids) {
      if (done.has(id) || !(inputs.get(id) ?? []).every((i) => done.has(i))) continue;
      done.add(id);
      out.push(id);
      progress = true;
    }
  }
  return [...out, ...ids.filter((id) => !done.has(id))];
}

interface Derivation {
  doc: BoardDoc;
  byId: ReadonlyMap<string, PrepNode>;
  inputs: Map<string, string[]>;
  outputs: Map<string, string[]>;
  queryOf: Map<string, string>;
  specs: Map<string, PrepSpec>;
  queries: Record<string, RecipeQuery>;
  fail: (node: string, code: string, message: string) => void;
}

/** Inputs and outputs of each prep node from the board's edges, and the query node of each query source. */
function wire(doc: BoardDoc, prep: readonly PrepNode[], byId: ReadonlyMap<string, PrepNode>) {
  const inputs = new Map<string, string[]>(prep.map((n) => [n.id, []]));
  const outputs = new Map<string, string[]>(prep.map((n) => [n.id, []]));
  const queryOf = new Map<string, string>();
  for (const e of Object.values(doc.edges)) {
    const from = doc.nodes[e.from];
    const to = byId.get(e.to);
    if (!to) continue;
    if (isQueryNode(from) && isSourceNode(to)) queryOf.set(to.id, from.queryId);
    else if (byId.has(e.from) && !inputs.get(to.id)!.includes(e.from)) {
      inputs.get(to.id)!.push(e.from);
      outputs.get(e.from)!.push(to.id);
    }
  }
  return { inputs, outputs, queryOf };
}

/** Each node's spec as written; names and specs that break the rules go to `fail`. */
function readSpecs(prep: readonly PrepNode[], fail: Derivation["fail"]): Map<string, PrepSpec> {
  const counts = new Map<string, number>();
  for (const n of prep) counts.set(prepName(n), (counts.get(prepName(n)) ?? 0) + 1);
  const specs = new Map<string, PrepSpec>();
  for (const n of prep) {
    const name = prepName(n);
    const raw = specFields(n.spec);
    if (!NAME.test(name)) fail(n.id, "bad_name", `Name ${JSON.stringify(name)} must match ^[a-z][a-z0-9_]{0,62}$.`);
    else {
      const r = parsePrepSpec(n.kind, raw);
      if ("problem" in r) fail(n.id, "invalid_spec", `${n.kind} "${name}": ${r.problem}`);
      if ((counts.get(name) ?? 0) > 1) fail(n.id, "duplicate_name", `Another prep node of this board is named "${name}".`);
    }
    specs.set(n.id, structuredClone(raw) as PrepSpec);
  }
  return specs;
}

function checkSource(d: Derivation, n: PrepNode, name: string) {
  const ins = d.inputs.get(n.id)!;
  const spec = d.specs.get(n.id) as SourceSpec;
  const origin = spec.origin;
  const queryId = d.queryOf.get(n.id);
  if (ins.length) {
    const from = ins.map((i) => `"${prepName(d.byId.get(i)!)}"`).join(", ");
    d.fail(n.id, "source_has_input", `Source "${name}" takes no input from ${from}.`);
  } else if (origin?.type === "query") {
    const q = queryId ? d.doc.queries[queryId] : undefined;
    if (!q) d.fail(n.id, "source_needs_query", `Source "${name}" reads a query: connect a query node to it.`);
    else {
      d.queries[queryId!] = { connectionId: q.connectionId, text: queryText(q), parameters: structuredClone(q.parameters) };
      spec.origin = { ...origin, queryId } as SourceSpec["origin"];
    }
  } else if (queryId) d.fail(n.id, "source_has_input", `Source "${name}" reads a file; it takes no query node.`);
}

function checkStep(d: Derivation, n: PrepNode, name: string) {
  const ins = d.inputs.get(n.id)!;
  if (!ins.length) d.fail(n.id, "step_needs_input", `Step "${name}" needs at least one input.`);
  const main = (d.specs.get(n.id) as StepSpec).main;
  const names = ins.map((i) => prepName(d.byId.get(i)!));
  if (main !== undefined && !names.includes(main)) d.fail(n.id, "unknown_main", `Step "${name}": main "${main}" is not one of its inputs (${names.join(", ") || "none"}).`);
}

function checkTable(d: Derivation, n: PrepNode, name: string, published: readonly PublishedTable[]) {
  const ins = d.inputs.get(n.id)!;
  const fed = ins.length === 1 && !isTableNode(d.byId.get(ins[0]));
  if (!fed) d.fail(n.id, "table_one_input", `Table "${name}" needs exactly one input, a source or a step; it has ${ins.length}.`);
  if (d.outputs.get(n.id)!.length) d.fail(n.id, "table_has_output", `Table "${name}" feeds no prep node; boards read it through the project connection.`);
  const owner = published.find((t) => t.name === name && t.board !== d.doc.id);
  if (owner) d.fail(n.id, "table_name_taken", `Table "${name}" is already published by board ${owner.board}.`);
}

/**
 * The recipe of `doc` and what is wrong with it, by node. `published`: the tables of the project, to
 * report a table name another board already publishes. Checks that need the files are the engine's.
 */
export function deriveRecipe(doc: BoardDoc, published: readonly PublishedTable[] = []): { recipe: Recipe; problems: RecipeProblem[] } {
  const prep = Object.values(doc.nodes).filter(isPrepNode);
  const byId = new Map<string, PrepNode>(prep.map((n) => [n.id, n]));
  const problems: RecipeProblem[] = [];
  const fail = (node: string, code: string, message: string) => {
    problems.push({ node, code, message });
  };
  const { inputs, outputs, queryOf } = wire(doc, prep, byId);
  const specs = readSpecs(prep, fail);
  const d: Derivation = { doc, byId, inputs, outputs, queryOf, specs, queries: {}, fail };
  for (const n of prep) {
    const name = prepName(n);
    if (n.kind === "source") checkSource(d, n, name);
    else if (n.kind === "step") checkStep(d, n, name);
    else checkTable(d, n, name, published);
  }

  const ids = prep.map((n) => n.id);
  const looped = cycles(ids, outputs);
  for (const id of ids) if (looped.has(id)) fail(id, "cycle", `"${prepName(byId.get(id)!)}" is part of a cycle.`);

  const nodes: RecipeNode[] = runOrder(ids, inputs).map((id) => {
    const n = byId.get(id)!;
    return { id, kind: n.kind, name: prepName(n), inputs: inputs.get(id)!, spec: specs.get(id)! };
  });
  return { recipe: { version: 1, board: doc.id, nodes, queries: d.queries }, problems };
}

import { produce } from "immer";
import { describe, expect, it } from "vitest";
import type { BoardDoc } from "../board/document";
import { parseSpec } from "../board/kinds";
import { applyPlan, planPatch } from "./patch";

// Checks the patches recorded by src-tauri/tests/view_kinds_e2e.rs; skipped without TRAMA_E2E_PATCH.
const env = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const file = env.TRAMA_E2E_PATCH;
const fsModule = "node:fs";

interface Recorded {
  board: BoardDoc;
  connection: string;
  patches: { ops: { op: string; ref?: string; kind?: string; view?: { kind: string; spec: Record<string, unknown> } }[] }[];
}

describe.skipIf(!file)("patches from a real agent", () => {
  it("plan without problems and carry valid view specs", async () => {
    const fs = (await import(/* @vite-ignore */ fsModule)) as { readFileSync(path: string, encoding: string): string };
    const rec = JSON.parse(fs.readFileSync(file!, "utf8")) as Recorded;
    let doc = rec.board;
    for (const p of rec.patches) {
      const refs = p.ops.filter((o) => o.op === "add_node" || o.op === "add_query").map((o) => o.ref ?? "x");
      let edges = 0;
      const newId = (prefix: string) => (prefix === "e" ? `e_${++edges}` : `${prefix}_${refs.shift()}`);
      const r = planPatch(doc, p.ops, newId, new Map([[rec.connection, "SQL"]]));
      expect(r).toHaveProperty("plan");
      if (!("plan" in r)) return;
      doc = produce(doc, (d) => applyPlan(d, r.plan));
    }
    const views = Object.values(doc.nodes).filter((n) => n.kind === "live");
    expect(views.length).toBeGreaterThan(0);
    for (const v of views) {
      const view = (v as unknown as { view: { kind: string; spec: Record<string, unknown> } }).view;
      expect(parseSpec(view.kind, view.spec)).toHaveProperty("spec");
    }
  });
});

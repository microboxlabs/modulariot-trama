// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyBoard, type BoardDoc } from "../../board/document";
import { prepNode, type PrepNode } from "../../board/prep";
import type { PrepClient } from "../../prep/client";
import type { NodeState, PrepRun, PrepState } from "../../prep/types";
import { FINISHED_MS, pillModel, RunPill } from "./RunPill";

const NOW = Date.parse("2026-12-13T15:20:00Z");
const ORDER = ["f", "p", "q", "t"];

function board(): BoardDoc {
  const doc = emptyBoard("Retornos");
  doc.id = "b_pill";
  const add = (id: string, node: PrepNode) => (doc.nodes[id] = { ...node, id } as PrepNode);
  add("f", prepNode("source", { name: "viajes", title: "Viajes", origin: { type: "file" } }, 0, 0, 1));
  add("p", prepNode("step", { name: "limpios", title: "Limpiar viajes", technique: "clean", says: "", language: "sql", code: "select 1" }, 0, 0, 2));
  add("q", prepNode("step", { name: "cruce", title: "Cruzar con tarifas", technique: "join", says: "", language: "sql", code: "select 1" }, 0, 0, 3));
  add("t", prepNode("table", { name: "consumo", description: "" }, 0, 0, 4));
  doc.edges = { a: { id: "a", from: "q", to: "t" } };
  return doc;
}

const done = (at = "2026-12-13T15:10:00Z"): NodeState => ({ status: "done", quality: "complete", rowsOut: 100, at, seconds: 1.2 });
const model = (nodes: Record<string, NodeState>, run?: PrepRun, download: number | null = null) =>
  pillModel(board(), ORDER, { board: "b_pill", nodes, run, engine: "ready" }, (id) => nodes[id], NOW, () => NOW - 3000, download);

describe("pillModel", () => {
  it("says the steps are up to date when every node is done", () => {
    const m = model({ f: done(), p: done(), q: done(), t: done() });
    expect(m.plain).toMatch(/^3 pasos al día · hoy \d\d:\d\d$/);
    expect(m.segments.map((s) => s.seg)).toEqual(["idle", "idle", "idle"]);
    expect(m.button).toMatchObject({ label: "Ejecutar", primary: false });
  });

  it("counts the steps to run and makes Ejecutar the primary action", () => {
    const m = model({ f: done(), p: { status: "stale" }, q: { status: "stale" }, t: { status: "stale" } });
    expect(m.plain).toBe("2 pasos por ejecutar");
    expect(m.segments.map((s) => s.seg)).toEqual(["idle", "stale", "stale"]);
    expect(m.button).toMatchObject({ label: "Ejecutar", primary: true, act: "run" });
  });

  it("names the step that runs, its place and its seconds, with Detener", () => {
    const run: PrepRun = { id: "r", status: "running", pass: "complete", order: ORDER, current: "q", startedAt: "2026-12-13T15:19:50Z" };
    const m = model({ f: done(), p: done(), q: { status: "running" }, t: { status: "queued" } }, run);
    expect(m.plain).toBe("Paso 3 de 3 · Cruzar con tarifas · 3 s");
    expect(m.segments.map((s) => s.seg)).toEqual(["done", "done", "now"]);
    expect(m.button).toMatchObject({ label: "Detener", act: "stop" });
  });

  it("shows a table being published as the step that feeds it", () => {
    const run: PrepRun = { id: "r", status: "running", pass: "complete", order: ORDER, current: "t", startedAt: "2026-12-13T15:19:50Z" };
    const m = model({ f: done(), p: done(), q: done(), t: { status: "running" } }, run);
    expect(m.plain).toBe("Paso 3 de 3 · Cruzar con tarifas · 3 s");
    expect(m.segments.map((s) => s.seg)).toEqual(["done", "done", "now"]);
  });

  it("says the preview is ready while the complete pass runs", () => {
    const run: PrepRun = { id: "r", status: "running", pass: "complete", order: ORDER, current: "p", startedAt: "2026-12-13T15:19:50Z" };
    const m = model({ f: done(), p: { status: "running" }, q: { status: "queued" }, t: { status: "done", quality: "sample", rowsOut: 50 } }, run);
    expect(m.plain).toBe("Vista previa lista · completando…");
    expect(m.chip).toBe("Muestra");
  });

  it("says how long a run took for a few seconds after it ends", () => {
    const run: PrepRun = { id: "r", status: "done", pass: "complete", order: ORDER, startedAt: new Date(NOW - 7000).toISOString(), finishedAt: new Date(NOW - 1000).toISOString() };
    const nodes = { f: done(), p: done(), q: done(), t: done() };
    expect(model(nodes, run).plain).toBe("Listo en 6 s · 1 tabla");
    const later = pillModel(board(), ORDER, { board: "b_pill", nodes, run, engine: "ready" }, (id) => nodes[id as keyof typeof nodes], NOW + FINISHED_MS, () => NOW, null);
    expect(later.plain).toMatch(/al día/);
  });

  it("names the failed step and offers Ver", () => {
    const m = model({ f: done(), p: { status: "error", error: { code: "syntax", message: "Parser Error" } }, q: { status: "stale" }, t: { status: "stale" } });
    expect(m.plain).toBe("Falló el paso 2 · Limpiar viajes");
    expect(m.failed).toBe("p");
    expect(m.segments[1].seg).toBe("failed");
    expect(m.button).toMatchObject({ label: "Ver", act: "see" });
  });

  it("shows the engine download", () => {
    expect(model({ f: { status: "stale" } }, undefined, 0.45).plain).toBe("Descargando el motor de datos… 45 %");
  });

  it("marks a step that waits for review", () => {
    const m = model({ f: done(), p: { status: "needs_review" }, q: { status: "stale" }, t: { status: "stale" } });
    expect(m.segments[1].seg).toBe("review");
  });
});

describe("RunPill", () => {
  let host: HTMLElement;
  let root: Root;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  function fakePrep(state: PrepState | undefined, recipe = true) {
    return {
      subscribe: () => () => {},
      version: 1,
      recipe: () => (recipe ? { board: "b_pill", nodes: ORDER.map((id) => ({ id })) } : null),
      state: () => state,
      nodeState: (_b: string, id: string) => state?.nodes[id],
      changedAt: () => Date.now(),
      installing: () => undefined,
      runWaiting: () => false,
      engineMissing: () => false,
      setDoc: vi.fn(),
      run: vi.fn(() => Promise.resolve({ runId: "r" })),
      cancel: vi.fn(() => Promise.resolve()),
      installCapability: vi.fn(() => Promise.resolve()),
    } as unknown as PrepClient & { run: ReturnType<typeof vi.fn> };
  }

  it("is not shown on a board without prep nodes", () => {
    act(() => root.render(<RunPill doc={board()} prep={fakePrep(undefined, false)} onShow={() => {}} onFailed={() => {}} onToast={() => {}} />));
    expect(host.innerHTML).toBe("");
  });

  it("runs, lists the nodes in run order, centres one, and opens a failed step", () => {
    const onShow = vi.fn();
    const onFailed = vi.fn();
    const state: PrepState = { board: "b_pill", engine: "ready", nodes: { f: done(), p: { status: "stale" }, q: { status: "stale" }, t: { status: "stale" } } };
    const prep = fakePrep(state);
    act(() => root.render(<RunPill doc={board()} prep={prep} onShow={onShow} onFailed={onFailed} onToast={() => {}} />));
    expect(host.querySelector(".run-text")?.textContent).toBe("2 pasos por ejecutar");
    act(() => host.querySelector<HTMLButtonElement>(".run-btn")!.click());
    expect(prep.run).toHaveBeenCalled();

    act(() => host.querySelector<HTMLButtonElement>(".run-track")!.click());
    const rows = [...document.querySelectorAll<HTMLButtonElement>(".run-pop button")];
    expect(rows.map((b) => b.querySelector(".run-name")?.textContent)).toEqual(["Viajes", "Limpiar viajes", "Cruzar con tarifas", "consumo"]);
    expect(rows[0].querySelector(".run-rows")?.textContent).toBe("100 filas");
    act(() => rows[2].click());
    expect(onShow).toHaveBeenCalledWith("q");

    state.nodes.p = { status: "error", error: { code: "syntax", message: "x" } };
    act(() => root.render(<RunPill doc={board()} prep={fakePrep({ ...state })} onShow={onShow} onFailed={onFailed} onToast={() => {}} />));
    expect(host.querySelector(".run-text")?.textContent).toBe("Falló el paso 2 · Limpiar viajes");
    act(() => host.querySelector<HTMLButtonElement>(".run-btn")!.click());
    expect(onFailed).toHaveBeenCalledWith("p");
  });
});

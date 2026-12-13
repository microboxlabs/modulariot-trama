// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyBoard, type BoardDoc } from "../../board/document";
import { prepNode, type PrepNode } from "../../board/prep";
import { BoardStore } from "../../board/store";
import type { BoardView } from "../../board/view";
import { PrepClient } from "../../prep/client";
import { Miniatures } from "../../prep/miniatures";
import { TableReaders } from "../../prep/readers";
import { FILE_ROWS, NODE_MS, simulatedPrepTransport } from "../../prep/simulated";
import type { Manifest } from "../../prep/types";
import { Sheet } from "./Sheet";
import { setSheetView } from "./sheetState";

vi.mock("../live/SqlCodeEditor", () => ({
  default: ({ value, onChange, label }: { value: string; onChange: (t: string) => void; label: string }) => (
    <textarea aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

let host: HTMLElement;
let root: Root;
let prep: PrepClient;
let store: BoardStore;
let miniatures: Miniatures;
const onOpenBoard = vi.fn();
const view = { toggleQuery: vi.fn() } as unknown as BoardView;

function board(): BoardDoc {
  const doc = emptyBoard("Retornos");
  doc.id = "b_sheet";
  const add = (id: string, node: PrepNode) => (doc.nodes[id] = { ...node, id } as PrepNode);
  add("f", prepNode("source", { name: "viajes", title: "Viajes", origin: { type: "file" } }, 0, 0, 1));
  add("w", prepNode("source", { name: "tarifas", title: "Tarifas", origin: { type: "file" } }, 0, 400, 2));
  add("p", prepNode("step", {
    name: "viajes_limpios", title: "Limpiar viajes", technique: "clean", says: "Quita los viajes sin camión", language: "sql", code: "select * from viajes", key: ["id"],
    checks: [{ type: "unique", columns: ["id"] }, { type: "complete", columns: ["cantidad"] }],
  }, 400, 0, 3));
  add("q", prepNode("step", { name: "sin_clave", title: "Sin clave", technique: "clean", says: "", language: "sql", code: "select * from viajes" }, 400, 300, 4));
  add("t", prepNode("table", { name: "viajes_finales", description: "Un viaje por fila." }, 800, 0, 5));
  doc.edges = { a: { id: "a", from: "f", to: "p" }, b: { id: "b", from: "f", to: "q" }, c: { id: "c", from: "p", to: "t" } };
  return doc;
}

/** A board of the project with a query on the project data that reads `viajes_finales`. */
function reader(): BoardDoc {
  const doc = emptyBoard("Bodega · Cobertura");
  doc.id = "b_reader";
  doc.queries.q = { connectionId: "proyecto", kind: "SQL", statement: "select * from viajes_finales", parameters: [], refresh: { everySeconds: 60 } };
  doc.nodes.n = { id: "n", kind: "query", queryId: "q", x: 0, y: 0, w: 280, h: 56, z: 1, spec: {} };
  return doc;
}

const manifest = { name: "viajes_finales", description: "", board: "b_sheet", node: "t", columns: [], rows: 10, bytes: 0, quality: "example", recipe: "", publishedAt: "", checks: [] } satisfies Manifest;

const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const render = (id: string) => act(() => root.render(<Sheet node={store.get().nodes[id] as PrepNode} doc={store.get()} view={view} store={store} prep={prep} miniatures={miniatures} onOpenBoard={onOpenBoard} onToast={() => {}} />));
const tabs = () => [...host.querySelectorAll('[role="tab"]')].map((t) => t.textContent);
const tab = (label: string) => [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) => t.textContent?.startsWith(label))!;
const button = (text: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === text);
const rows = () => [...host.querySelectorAll('[role="row"]')].slice(1).map((r) => Number(r.getAttribute("aria-rowindex")));

beforeEach(async () => {
  vi.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  store = new BoardStore(board());
  prep = PrepClient.create(simulatedPrepTransport(), "p1");
  prep.setDoc(store.get());
  const readers = new TableReaders(async () => reader());
  miniatures = new Miniatures({
    readers, tables: async () => [manifest], read: async () => null, runProject: async () => ({ columns: ["a"], rows: [{ a: 1 }], rowCount: 1, truncated: false }),
    draw: async (_doc, _rows, sizes) => sizes.map(() => document.createElement("canvas")), theme: () => "day",
  });
  await readers.sync([{ id: "b_reader", title: "Bodega · Cobertura", updatedAt: "2026-12-13T10:00:00Z", nodeCount: 1 }]);
  await tick(400);
  for (const id of ["f", "w", "p", "q", "t"]) setSheetView(id, { tab: "result", check: null });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  prep.dispose();
  vi.useRealTimers();
});

async function loadAndRun() {
  await act(async () => {
    await prep.loadFile("f", { token: "browser/viajes.csv" }, "viajes.csv");
    await prep.run();
  });
  await tick(NODE_MS * 5);
}

describe("Sheet", () => {
  it("names a step's tabs with their counts and says why a tab has no rows", async () => {
    render("p");
    expect(tabs()).toEqual(["Resultado", "Entran", "Fuera", "Comprobaciones2", "Cómo"]);
    expect(host.textContent).toContain("Este paso todavía no se ejecuta.");

    render("w");
    expect(tabs()).toEqual(["Resultado", "Comprobaciones0", "Cómo"]);
    expect(host.textContent).toContain("Falta este archivo. Arrástralo aquí.");

    render("q");
    act(() => tab("Fuera").click());
    expect(host.textContent).toContain("no tiene una columna clave");
  });

  it("pages the rows in and draws only the ones in view", async () => {
    await loadAndRun();
    render("p");
    await tick(10);
    const left = Math.round(FILE_ROWS * 0.035);
    expect(tab("Resultado").textContent).toBe(`Resultado${(FILE_ROWS - left).toLocaleString("es-CL")}`);
    const grid = host.querySelector('[role="grid"]')!;
    expect(Number(grid.getAttribute("aria-rowcount"))).toBe(FILE_ROWS - left + 1);
    expect(rows().length).toBeLessThan(40);
    expect(rows()[0]).toBe(2);
    expect(host.querySelector('[role="gridcell"]')?.textContent).not.toBe("");

    const scroller = host.querySelector<HTMLElement>(".pp-scroll")!;
    act(() => {
      scroller.scrollTop = 28 * 5000;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await tick(10);
    expect(rows()[0]).toBeGreaterThan(4990);
    expect(rows().length).toBeLessThan(40);
    expect(host.querySelector(".pp-tr .pp-td")?.textContent).not.toBe("");
    expect(host.querySelector(".pp-foot")?.textContent).toContain("de 8.618 filas");
  });

  it("lists checks in words and shows a failing check's rows in the grid", async () => {
    await loadAndRun();
    render("p");
    act(() => tab("Comprobaciones").click());
    const items = [...host.querySelectorAll(".pp-checks li")].map((li) => li.textContent);
    expect(items).toEqual(["id no se repiteSe cumple", "Toda fila tiene cantidad3 filas sin valorVer filas"]);

    act(() => button("Ver filas")!.click());
    await tick(10);
    expect(tab("Resultado").getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector(".pp-note")?.textContent).toContain("Toda fila tiene cantidad");
    expect(rows()).toEqual([2, 3, 4]);
    expect(host.querySelector(".pp-td.flag")).not.toBeNull();

    act(() => button("Quitar filtro")!.click());
    await tick(10);
    expect(host.querySelector(".pp-note")).toBeNull();
  });

  it("lists the boards that read a table with their pictures, and opens one", async () => {
    render("t");
    expect(host.querySelector(".pp-side")?.textContent).toBe("Ninguna pizarra la usa todavía.");
    await act(() => miniatures.loadTables());
    await tick(10);
    expect(host.querySelector(".pp-side-title")?.textContent).toBe("La usa 1 pizarra");
    const card = host.querySelector<HTMLButtonElement>("button.pp-board")!;
    expect(card.getAttribute("aria-label")).toBe("Abrir Bodega · Cobertura");
    expect(card.querySelector(".pp-chip")?.textContent).toBe("Ejemplo");
    expect(card.querySelector("canvas.pp-pic")).not.toBeNull();
    card.focus();
    expect(document.activeElement).toBe(card);
    act(() => card.click());
    expect(onOpenBoard).toHaveBeenCalledWith("b_reader");
  });

  it("saves an edit of the code through the board and marks the step stale", async () => {
    await loadAndRun();
    expect(prep.nodeState("b_sheet", "p")?.status).toBe("done");
    render("p");
    act(() => tab("Cómo").click());
    await tick(10);
    const code = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Consulta SQL del paso"]')!;
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    act(() => {
      set.call(code, "select * from viajes where camion is not null");
      code.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await tick(700);
    expect((store.get().nodes.p.spec as { code: string }).code).toBe("select * from viajes where camion is not null");
    prep.setDoc(store.get());
    await tick(400);
    expect(prep.nodeState("b_sheet", "p")?.status).toBe("stale");
  });
});

import { describe, expect, it, vi } from "vitest";
import { emptyBoard, summarize, type BoardDoc, type BoardNode } from "../board/document";
import { BoardStore } from "../board/store";
import { boardSnapshot } from "../export/exporter";
import { AgentDispatcher, type AgentHost, type Reply } from "./agent";

vi.mock("../export/exporter", async (real) => ({
  ...(await real<typeof import("../export/exporter")>()),
  boardImage: vi.fn(async (_src, format: string, quality: { scale?: number }, nodes?: string[]) => ({
    bytes: new Uint8Array(format === "png" ? 10 : 20), width: 100 * (quality.scale ?? 1), height: 50, reduced: false, problems: nodes ? ["uno"] : [],
  })),
  boardSnapshot: vi.fn(async (_src, _data, region) => ({ image: "AAAA", width: 10, height: 5, region, scale: 1, problems: ["mapa"] })),
}));
vi.mock("../story/export", () => ({
  storyHtml: vi.fn(async (format: string, story: { title: string }) => ({ html: `<!doctype html><title>${story.title}</title>${format}`, problems: [] })),
}));

let z = 0;
const note = (id: string, text: string, x = 0, y = 0): BoardNode => ({ id, kind: "note", x, y, w: 300, h: 160, z: z++, spec: { text } });

function setup(open = true) {
  const doc: BoardDoc = emptyBoard("Ventas: julio");
  doc.nodes.n1 = note("n1", "# ¿Por qué cayeron las ventas?");
  doc.nodes.v1 = { id: "v1", kind: "live", x: 400, y: 0, w: 400, h: 260, z: z++, spec: {}, view: { kind: "table", spec: {} } };
  doc.nodes.q1 = { id: "q1", kind: "query", x: 0, y: 400, w: 280, h: 56, z: z++, spec: {}, queryId: "qq" } as BoardNode;
  const plan = emptyBoard("Plan: ventas");
  const saved: { name: string; size: number }[] = [];
  const store = new BoardStore(doc);
  const host: AgentHost = {
    project: () => ({ id: "p1", name: "Uno", path: "/home/ana/Trama/Uno" }),
    projectAt: () => null,
    list: async () => [summarize(doc), summarize(plan)],
    current: () => (open ? store : null),
    load: async (id) => [doc, plan].find((d) => d.id === id)!,
    save: async () => {},
    remove: async () => true,
    open: async () => store,
    show: async () => store,
    onCall: () => {},
    onEdit: () => {},
    connections: async () => [],
    liveRead: async () => null,
    exportSource: async (d) => ({ src: { doc: d, live: null }, problems: open ? [] : ["sin filas"] }),
    saveExport: async (name, bytes) => {
      saved.push({ name, size: bytes.length });
      return `/home/ana/Trama/Uno/exportaciones/${name}`;
    },
  };
  return { d: new AgentDispatcher(host), doc, saved };
}

const call = (d: AgentDispatcher, tool: string, args: Record<string, unknown>) => d.handle({ tool, args, client: "claude-code" });
const ok = (r: Reply) => {
  if ("error" in r) throw new Error(JSON.stringify(r.error));
  return r.ok as Record<string, unknown>;
};
const err = (r: Reply) => ("error" in r ? r.error : { code: "ok", message: "" });

describe("board_snapshot", () => {
  it("draws the board from its rows, with a text for each query and filter node only", async () => {
    const { d, doc } = setup(false);
    const region = { x: 0, y: 0, w: 100, h: 50 };
    expect(ok(await call(d, "board_snapshot", { boardId: doc.id, region, maxSize: 5000 }))).toEqual({ image: "AAAA", width: 10, height: 5, region, scale: 1, problems: ["sin filas", "mapa"] });
    expect(vi.mocked(boardSnapshot)).toHaveBeenLastCalledWith({ doc, live: null }, { q1: expect.stringContaining("Consulta") }, region, 2048);
  });
});

describe("board_export", () => {
  it("writes the open board by default, and one node under its own name", async () => {
    const { d, saved } = setup();
    expect(ok(await call(d, "board_export", { format: "png" }))).toEqual({
      boardId: expect.any(String), path: "/home/ana/Trama/Uno/exportaciones/Ventas julio.png", format: "png", width: 200, height: 50, scale: 2, bytes: 10, problems: [],
    });
    expect(ok(await call(d, "board_export", { format: "png", dpi: 300 }))).toMatchObject({ dpi: 300 });
    expect(ok(await call(d, "board_export", { format: "svg", nodeIds: ["v1"] }))).toMatchObject({ format: "svg", problems: ["uno"] });
    expect(saved.map((s) => s.name)).toEqual(["Ventas julio.png", "Ventas julio.png", "Ventas julio - Tabla.svg"]);
  });

  it("refuses bad arguments and data nodes by field", async () => {
    const { d } = setup();
    expect(err(await call(d, "board_export", { format: "jpg" })).code).toBe("invalid_arguments");
    expect(err(await call(d, "board_export", { format: "png", scale: 3 })).code).toBe("invalid_arguments");
    expect(err(await call(d, "board_export", { format: "png", scale: 2, dpi: 300 })).code).toBe("invalid_arguments");
    expect(err(await call(d, "board_export", { format: "svg", scale: 2 })).message).toContain("png only");
    expect(err(await call(d, "board_export", { format: "png", nodeIds: ["v1", "zz"] }))).toMatchObject({ code: "node_not_found", message: expect.stringContaining("nodeIds.1") });
    expect(err(await call(d, "board_export", { format: "png", nodeIds: ["q1"] })).message).toContain("nodeIds.0: q1 is a query node");
    expect(err(await call(d, "board_export", { format: "png", size: 2 })).code).toBe("invalid_arguments");
  });

  it("needs a boardId when no board is open and passes on missing rows", async () => {
    const { d, doc } = setup(false);
    expect(err(await call(d, "board_export", { format: "png" })).message).toContain("pass boardId");
    expect(ok(await call(d, "board_export", { boardId: doc.id, format: "png" }))).toMatchObject({ problems: ["sin filas"] });
  });
});

describe("story_get and story_export", () => {
  it("returns the default story and writes the three formats", async () => {
    const { d, saved } = setup();
    const { story } = ok(await call(d, "story_get", {})) as { story: { title: string; question?: string } };
    expect(story).toMatchObject({ title: "Ventas: julio", question: "¿Por qué cayeron las ventas?" });
    const mine = { title: "Las ventas cayeron por el cierre de dos tiendas", sections: [{ kind: "finding", heading: "Dos tiendas explican la caída", figures: [{ nodes: ["v1"] }], evidence: "Tabla", limits: "Un mes" }] };
    for (const format of ["slides", "page", "report"]) {
      const r = ok(await call(d, "story_export", { format, story: mine }));
      expect(r).toMatchObject({ format, selfContained: true, path: expect.stringMatching(/^\/home\/ana\/Trama\/Uno\/exportaciones\/Las ventas/) });
      expect("note" in r).toBe(format === "report");
    }
    expect(saved.map((s) => s.name)).toEqual([
      "Las ventas cayeron por el cierre de dos tiendas - presentación.html",
      "Las ventas cayeron por el cierre de dos tiendas.html",
      "Las ventas cayeron por el cierre de dos tiendas - informe.html",
    ]);
  });

  it("names the field of an invalid story or figure", async () => {
    const { d } = setup();
    const bad = (story: unknown) => call(d, "story_export", { format: "page", story });
    expect(err(await bad({ title: "", sections: [] }))).toMatchObject({ code: "invalid_story", message: expect.stringContaining("title") });
    expect(err(await bad({ title: "T", sections: [{ kind: "chart", heading: "H" }] })).message).toContain("story.sections.0.kind");
    expect(err(await bad({ title: "T", sections: [{ kind: "text", heading: "H", figures: [{ nodes: ["v1", "nope"] }] }] })).message).toContain("story.sections.0.figures.0.nodes.1");
    expect(err(await bad({ title: "T", sections: [{ kind: "text", heading: "H", figures: [{ nodes: ["q1"] }] }] })).message).toContain("query node");
    expect(err(await call(d, "story_export", { format: "pdf", story: { title: "T", sections: [] } })).code).toBe("invalid_arguments");
  });
});

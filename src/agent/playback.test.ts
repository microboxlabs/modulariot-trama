import { describe, expect, it } from "vitest";
import { produce } from "immer";
import { emptyBoard, type BoardDoc } from "../board/document";
import { CAP_S, FLY_S, diffSteps, edgeShown, fastForward, heldRect, planPlayback, typedText } from "./playback";

function board(): BoardDoc {
  return produce(emptyBoard("Prueba"), (d) => {
    d.queries.q1 = { connectionId: "c1", kind: "SQL", statement: "select 1", parameters: [], refresh: { everySeconds: 30 }, title: "Tratamientos" };
    d.nodes.nq = { id: "nq", kind: "query", x: 0, y: 0, w: 280, h: 56, z: 1, spec: { expanded: false }, queryId: "q1" };
    d.nodes.nv = { id: "nv", kind: "live", x: 400, y: 0, w: 360, h: 220, z: 2, spec: {}, view: { kind: "timeseries", spec: { time: "t", value: "v", label: "Serie" } } };
    d.nodes.nn = { id: "nn", kind: "note", x: 0, y: 300, w: 220, h: 140, z: 3, spec: { text: "Hola" } };
    d.edges.e1 = { id: "e1", from: "nq", to: "nv" };
  });
}

describe("diffSteps", () => {
  it("names each change in operation order with a Spanish label", () => {
    const before = board();
    const after = produce(before, (d) => {
      d.nodes.nv.w = 500;
      d.nodes.nn.spec.text = "Hola mundo";
      d.queries.q1.statement = "select 2";
      d.nodes.n2 = { id: "n2", kind: "note", x: 0, y: 600, w: 220, h: 140, z: 4, spec: { text: "Nueva" } };
      d.edges.e2 = { id: "e2", from: "nn", to: "n2" };
    });
    const steps = diffSteps(before, after, ["n2", "e2", "nv", "nq", "nn"]);
    expect(steps.map((s) => [s.kind, s.nodeId ?? s.edgeId, s.label])).toEqual([
      ["create", "n2", "añadiendo una nota"],
      ["connect", "e2", "conectando"],
      ["resize", "nv", "redimensionando"],
      ["query", "nq", "escribiendo consulta"],
      ["text", "nn", "escribiendo en «Hola»"],
    ]);
    expect(steps[2]).toMatchObject({ corner: "se", done: "redimensionó «Serie»", from: { w: 360 }, to: { w: 500 } });
  });

  it("names filters when they are added or their conditions change", () => {
    const before = board();
    const added = produce(before, (d) => {
      d.nodes.nf = { id: "nf", kind: "filter", x: 0, y: 300, w: 380, h: 96, z: 5, spec: { conditions: [], text: "" } };
    });
    const changed = produce(added, (d) => {
      d.nodes.nf.spec = { conditions: [], text: "norte" };
    });
    expect(diffSteps(before, added, ["nf"]).map((s) => s.label)).toEqual(["añadiendo un filtro"]);
    expect(diffSteps(added, changed, ["nf"]).map((s) => [s.label, s.done])).toEqual([["ajustando el filtro", "ajustó el filtro"]]);
  });

  it("removes edges together with their node and changes of view kind pulse", () => {
    const before = board();
    const after = produce(before, (d) => {
      delete d.nodes.nq;
      delete d.edges.e1;
      d.nodes.nv.view = { kind: "indicator", spec: { value: "v" } };
    });
    const steps = diffSteps(before, after);
    expect(steps.map((s) => s.kind)).toEqual(["delete", "config"]);
    expect(steps[0]).toMatchObject({ nodeId: "nq", edges: ["e1"], label: "quitando «Tratamientos»" });
    expect(steps[1]).toMatchObject({ pulse: true, label: "cambiando a indicador" });
  });

  it("finds query settings, moves and the title", () => {
    const before = board();
    const after = produce(before, (d) => {
      d.queries.q1.refresh.everySeconds = 60;
      d.nodes.nn.x = 50;
      d.title = "Otra";
    });
    expect(diffSteps(before, after).map((s) => s.label)).toEqual(["cada 60 s", "moviendo «Hola»", "renombrando la pizarra"]);
  });
});

describe("planPlayback", () => {
  it("plays steps one after another within the budget", () => {
    const before = board();
    const after = produce(before, (d) => {
      d.nodes.nv.x = 600;
      d.nodes.nn.spec.text = "Adiós";
    });
    const pb = planPlayback(before, after);
    expect(pb.steps).toHaveLength(2);
    const [a, b] = pb.steps;
    expect(a.start).toBe(0);
    expect(a.act).toBeCloseTo(FLY_S);
    expect(b.start).toBeCloseTo(a.end);
    for (const s of pb.steps) expect(s.end - s.start).toBeGreaterThanOrEqual(0.25);
    expect(pb.total).toBeLessThan(1.2);
    expect(pb.rushed).toBe(0);
  });

  it("compresses a long patch and plays the rest together at the end", () => {
    const before = board();
    const after = produce(before, (d) => {
      for (let i = 0; i < 40; i++) d.nodes[`m${i}`] = { id: `m${i}`, kind: "note", x: i * 10, y: 900, w: 220, h: 140, z: 10 + i, spec: { text: `${i}` } };
    });
    const pb = planPlayback(before, after);
    expect(pb.steps).toHaveLength(40);
    expect(pb.rushed).toBeGreaterThan(20);
    expect(pb.total).toBeLessThanOrEqual(CAP_S + FLY_S);
    const last = pb.steps.slice(-pb.rushed);
    expect(new Set(last.map((s) => s.act)).size).toBe(1);
  });

  it("shows only final states under reduced motion", () => {
    const before = board();
    const after = produce(before, (d) => {
      d.nodes.nv.w = 420;
    });
    const pb = planPlayback(before, after, [], true);
    expect(pb.total).toBe(0);
    expect(heldRect(pb.steps[0], 0)).toBeNull();
  });
});

describe("playback state", () => {
  const before = board();
  const after = produce(before, (d) => {
    d.nodes.nv.w = 500;
    d.nodes.nn.spec.text = "Hola mundo entero";
    delete d.edges.e1;
    d.edges.e3 = { id: "e3", from: "nn", to: "nv" };
  });
  const pb = planPlayback(before, after, ["nv", "nn", "e1", "e3"]);
  const byKind = (k: string) => pb.steps.find((s) => s.kind === k)!;

  it("holds, types and draws each change, and equals the document at the end", () => {
    const resize = byKind("resize");
    expect(heldRect(resize, 0)).toEqual({ x: 400, y: 0, w: 360, h: 220 });
    const text = byKind("text");
    expect(typedText(text, text.act)).toBe("Hola");
    const mid = typedText(text, (text.act + text.end) / 2)!;
    expect(mid.startsWith("Hola") && mid.length > 4 && mid.length < 17).toBe(true);
    expect(edgeShown(byKind("connect"), byKind("connect").act)).toBe(0);
    expect(edgeShown(byKind("disconnect"), byKind("disconnect").act)).toBe(1);

    for (const s of pb.steps) {
      expect(heldRect(s, pb.total)).toBeNull();
      expect(typedText(s, pb.total)).toBeNull();
      expect(edgeShown(s, pb.total)).toBe(s.kind === "connect" ? 1 : 0);
    }
  });

  it("fast-forwards to the final state at once", () => {
    const ff = fastForward(pb, 0.05);
    expect(ff.total).toBe(0.05);
    for (const s of ff.steps) {
      expect(heldRect(s, 0.05)).toBeNull();
      expect(typedText(s, 0.05)).toBeNull();
    }
  });
});

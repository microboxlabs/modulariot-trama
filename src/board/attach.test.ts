import { describe, expect, it } from "vitest";
import { addRefs, describeRef, liveRefs, MAX_ATTACHED, referenceBlock, withNodeRefs } from "./attach";
import { emptyBoard, noteNode, type BoardDoc } from "./document";

function board(): BoardDoc {
  const doc = emptyBoard();
  doc.id = "b_1";
  doc.nodes.n = { ...noteNode(0, 0, 1), id: "n", spec: { text: "\n  Revisar la sala 3\nsegunda línea" } };
  doc.nodes.q = { id: "q", kind: "query", x: 0, y: 0, w: 280, h: 56, z: 2, spec: {}, queryId: "q_1" };
  doc.nodes.v = { id: "v", kind: "live", x: 400, y: 0, w: 520, h: 320, z: 3, spec: {}, view: { kind: "table", spec: { key: "unidad", label: "Unidades \"frías\"" } } };
  doc.edges.e = { id: "e", from: "q", to: "v" };
  doc.queries.q_1 = { connectionId: "c", kind: "SQL", statement: "select 1", parameters: [], refresh: { everySeconds: 30 }, title: "Lecturas" };
  return doc;
}

describe("attached nodes", () => {
  it("adds without repeats and caps the list", () => {
    const one = addRefs([], [{ nodeId: "a" }, { nodeId: "a" }, { nodeId: "a", row: { column: "k", key: "1" } }]);
    expect(one).toEqual({ list: [{ nodeId: "a" }, { nodeId: "a", row: { column: "k", key: "1" } }], dropped: 0 });
    const many = addRefs([], Array.from({ length: MAX_ATTACHED + 2 }, (_, i) => ({ nodeId: `n${i}` })));
    expect(many.list).toHaveLength(MAX_ATTACHED);
    expect(many.dropped).toBe(2);
  });

  it("drops refs of deleted nodes", () => {
    const doc = board();
    expect(liveRefs(doc, [{ nodeId: "n" }, { nodeId: "gone" }])).toEqual([{ nodeId: "n" }]);
  });

  it("describes notes, queries and views with the query a view shows", () => {
    const doc = board();
    expect(describeRef(doc, { nodeId: "n" })).toEqual({ nodeId: "n", kind: "note", title: "Revisar la sala 3" });
    expect(describeRef(doc, { nodeId: "q" })).toMatchObject({ kind: "query", queryId: "q_1", title: "Lecturas" });
    expect(describeRef(doc, { nodeId: "v", row: { column: "unidad", key: "U-104" } })).toMatchObject({ kind: "live", view: "table", queryId: "q_1", title: "Unidades \"frías\"" });
    expect(describeRef(doc, { nodeId: "gone" })).toBeNull();
  });

  it("writes one escaped line per node inside the block, before the prompt", () => {
    const doc = board();
    const refs = [describeRef(doc, { nodeId: "n" })!, describeRef(doc, { nodeId: "v", row: { column: "unidad", key: "U-<104>" } })!];
    expect(referenceBlock("b_1", refs)).toBe(
      '<trama-nodes board="b_1">\n' +
        '<node id="n" kind="note" title="Revisar la sala 3"/>\n' +
        '<node id="v" kind="live" view="table" query="q_1" title="Unidades &quot;frías&quot;" row-column="unidad" row-key="U-&lt;104&gt;"/>\n' +
        "</trama-nodes>",
    );
    expect(withNodeRefs("hola", "b_1", refs).endsWith("\n\nhola")).toBe(true);
    expect(withNodeRefs("hola", "b_1", [])).toBe("hola");
    expect(withNodeRefs("hola", null, refs)).toBe("hola");
  });
});

import { describe, expect, it } from "vitest";
import { emptyBoard, type BoardDoc, type BoardNode } from "../board/document";
import type { StoryAssets } from "./assets";
import { storyPage, storyReport, storySlides } from "./documents";
import { markdownHtml } from "./markdown";
import { parseStory } from "./story";
import { boardStory, readingOrder } from "./transform";

let z = 0;
const note = (id: string, text: string, x: number, y: number, extra: Partial<BoardNode> = {}): BoardNode => ({ id, kind: "note", x, y, w: 300, h: 160, z: z++, spec: { text }, ...extra });
const view = (id: string, title: string, x: number, y: number): BoardNode => ({ id, kind: "live", x, y, w: 400, h: 260, z: z++, spec: {}, view: { kind: "table", spec: { label: title } } });

function board(nodes: BoardNode[], title = "Puntualidad"): BoardDoc {
  const doc = emptyBoard(title);
  for (const n of nodes) doc.nodes[n.id] = n;
  return doc;
}

const noAssets: StoryAssets = { pictures: new Map(), fontCss: "", problems: [] };

describe("readingOrder", () => {
  it("reads rows left to right and frames as blocks", () => {
    const doc = board([note("c", "c", 600, 10), note("a", "a", 0, 0), note("b", "b", 0, 400), note("f2", "f2", 1200, 300), note("f1", "f1", 1200, 0)]);
    doc.frames.fr = { id: "fr", title: "", x: 1150, y: -50, w: 400, h: 600 };
    expect(readingOrder(doc, Object.values(doc.nodes)).map((n) => n.id)).toEqual(["a", "c", "f1", "f2", "b"]);
  });

  it("puts a node after the nodes whose edges point to it", () => {
    const doc = board([note("a", "a", 0, 0), note("b", "b", 400, 0)]);
    doc.edges.e = { id: "e", from: "b", to: "a" };
    expect(readingOrder(doc, Object.values(doc.nodes)).map((n) => n.id)).toEqual(["b", "a"]);
  });
});

describe("boardStory", () => {
  it("tells a plan board: question, findings with their views, decisions and what is left", () => {
    const doc = board(
      [
        note("q", "# ¿Por qué se atrasan las entregas?\nPara la gerencia de operaciones.\n### Hipótesis\n- El sur se atrasa más (gerente) → paso 2 · abierta", 0, 0, { spec: { text: "# ¿Por qué se atrasan las entregas?\nPara la gerencia de operaciones.\n### Hipótesis\n- El sur se atrasa más (gerente) → paso 2 · abierta", size: "large" } }),
        note("s1", "### 1. Medir la puntualidad\n**Pizarra:** Puntualidad\n**Datos:** despachos\n**Decisiones:** ninguna\n**Estado:** [hecho]{.green}", 0, 300),
        note("s2", "### 2. Comparar regiones\n**Pizarra:** Regiones\n**Datos:** despachos\n**Decisiones:** ninguna\n**Estado:** [pendiente]{.gray}", 340, 300),
        note("d", "## Decisiones\n- A tiempo: entregado el día prometido o antes (2026-12-01)\n- [ ] ¿Cuenta el sábado?", 0, 600),
        note("f", "## Hallazgos\n- El 38% de las entregas llega tarde. Evidencia: tabla Entregas tarde por semana. Límite: solo octubre. (2026-12-02)\n- Las rutas largas concentran los atrasos. Evidencia: Atrasos por ruta.", 520, 600),
        note("o", "## Preguntas para la operación\n- [ ] ¿Qué pasó en la semana 42? → paso 2 · jefe de bodega", 1040, 600),
        view("v1", "Atrasos por ruta", 0, 900),
        view("v2", "Entregas tarde por semana", 500, 900),
      ],
      "Plan: ¿Por qué se atrasan las entregas?",
    );
    const story = boardStory(doc, { now: new Date(2026, 11, 6) });
    expect(story.title).toBe("¿Por qué se atrasan las entregas?");
    expect(story.date).toBe("2026-12-06");
    expect(story.subtitle).toBe("Para la gerencia de operaciones.");
    expect(story.sections.map((s) => s.kind)).toEqual(["question", "finding", "finding", "text", "decisions", "next"]);
    const [, first, second] = story.sections;
    expect(first.heading).toBe("El 38% de las entregas llega tarde.");
    expect(first.evidence).toBe("tabla Entregas tarde por semana.");
    expect(first.limits).toBe("solo octubre.");
    expect(first.figures).toEqual([{ nodes: ["v2"], caption: "Entregas tarde por semana" }]);
    expect(second.figures?.[0].nodes).toEqual(["v1"]);
    expect(story.sections[3].body).toContain("1. **Medir la puntualidad** — [hecho]{.green}");
    expect(story.sections[5].body).toContain("Comparar regiones");
    expect(story.sections[5].body).toContain("¿Qué pasó en la semana 42?");
  });

  it("gives an arbitrary board text sections and one figure per view, with the note an edge links to it", () => {
    const doc = board([note("t", "## Contexto\nVentas de la semana.", 0, 0), view("v", "Ventas", 0, 300), note("c", "Sube los lunes.", 500, 300)]);
    doc.edges.e = { id: "e", from: "c", to: "v" };
    const story = boardStory(doc);
    expect(story.sections).toEqual([
      { kind: "text", heading: "Contexto", body: "Ventas de la semana." },
      { kind: "figure", heading: "Ventas", body: "Sube los lunes.", figures: [{ nodes: ["v"], caption: "Ventas" }] },
    ]);
  });

  it("skips empty notes", () => {
    const story = boardStory(board([note("e", "", 0, 0), note("t", "Texto.", 0, 300)]));
    expect(story.sections).toEqual([{ kind: "text", heading: "", body: "Texto." }]);
  });

  it("takes question and findings from the folder's plan board", () => {
    const plan = board([note("q", "# ¿Cuánto vendimos?", 0, 0), note("f", "## Hallazgos\n- Las ventas subieron 12%. Evidencia: Ventas", 0, 300)], "Plan: ¿Cuánto vendimos?");
    const doc = board([view("v", "Ventas por mes", 0, 0)], "Ventas");
    const story = boardStory(doc, { plan });
    expect(story.question).toBe("¿Cuánto vendimos?");
    expect(story.sections[1]).toMatchObject({ kind: "finding", heading: "Las ventas subieron 12%.", figures: [{ nodes: ["v"] }] });
  });
});

describe("documents", () => {
  const story = { title: "Entregas", date: "2026-12-06", question: "¿Llegan a tiempo?", sections: [{ kind: "finding" as const, heading: "Tarde el **38%**", limits: "octubre" }, { kind: "next" as const, heading: "Próximos pasos", body: "- Medir noviembre" }] };

  it("are single files in Spanish with no external resources", () => {
    for (const html of [storySlides(story, noAssets), storyPage(story, noAssets), storyReport(story, noAssets)]) {
      expect(html.startsWith("<!DOCTYPE html><html lang=\"es\">")).toBe(true);
      expect(html).toContain("<title>Entregas</title>");
      expect(html).not.toMatch(/(src|href)="(https?:)?\/\//);
      expect(html).not.toMatch(/@import|url\((?!data:)/);
      expect(html).toContain("6 de diciembre de 2026");
    }
  });

  it("number the slides and close with the next steps", () => {
    const html = storySlides(story, noAssets);
    expect(html.match(/<section class="slide /g)).toHaveLength(4);
    expect(html).toContain("04 / 04");
    expect(html).toContain("Tarde el <strong>38%</strong>");
  });
});

describe("markdownHtml", () => {
  it("renders lists, tasks, tags and escapes text", () => {
    expect(markdownHtml("- uno\n  - dos\n- [x] <b>")).toBe('<ul><li>uno<ul><li>dos</li></ul></li><li class="task done"><span class="box done" aria-label="hecho"></span>&lt;b&gt;</li></ul>');
    expect(markdownHtml("[hecho]{.green}")).toBe('<p><span class="tag tone-green">hecho</span></p>');
    expect(markdownHtml("- a\n1. b\n2. c")).toBe('<ul><li>a</li></ul><ol><li>b</li><li>c</li></ol>');
    expect(markdownHtml("3. Medir\n4. Comparar")).toBe('<ol start="3"><li>Medir</li><li>Comparar</li></ol>');
  });
});

describe("parseStory", () => {
  it("accepts a story and names what is wrong", () => {
    expect("story" in parseStory({ title: "T", sections: [{ kind: "finding", heading: "H", figures: [{ nodes: ["n1"] }] }] })).toBe(true);
    expect(parseStory({ title: "T", sections: [{ kind: "chart", heading: "H" }] })).toEqual({ error: expect.stringContaining("sections.0.kind") });
    expect(parseStory({ title: "T", date: "2026-02-31", sections: [] })).toEqual({ error: expect.stringContaining("date") });
    expect("story" in parseStory({ title: "T", date: "2028-02-29", sections: [] })).toBe(true);
    expect(parseStory({ title: "T", sections: [{ kind: "text", heading: "H", figures: [{ nodes: ["n1"], size: 2 }] }] })).toEqual({ error: expect.stringContaining("sections.0.figures.0") });
  });
});

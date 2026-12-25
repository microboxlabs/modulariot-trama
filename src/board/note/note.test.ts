import { describe, expect, it } from "vitest";
import { layoutNote, type Item } from "./layout";
import { noteAssets, parseNote, plainText, toggleTask } from "./markdown";
import { spanAt, spanAttrs } from "./span";
import { DEFAULT_STYLE, noteStyle } from "./style";

const measure = (font: string, s: string) => s.length * (Number(/(\d+(?:\.\d+)?)px/.exec(font)?.[1] ?? 14) * 0.5);
const noImages = () => null;
const texts = (items: Item[]) => items.filter((i): i is Extract<Item, { k: "text" }> => i.k === "text").map((i) => i.text);

describe("colour spans", () => {
  it("reads text colour, highlight and both", () => {
    expect(spanAt("[hola]{.red} y más")).toEqual({ inner: "hola", color: "red", length: 12 });
    expect(spanAt("[x]{.bg-yellow}")).toMatchObject({ inner: "x", bg: "yellow" });
    expect(spanAt("[a [b] c]{ .blue .bg-gray }")).toMatchObject({ inner: "a [b] c", color: "blue", bg: "gray" });
    expect(spanAttrs("green", "yellow")).toBe("{.green .bg-yellow}");
  });

  it("leaves links, unknown classes and plain brackets alone", () => {
    expect(spanAt("[texto](https://example.com)")).toBeNull();
    expect(spanAt("[x]{.orange}")).toBeNull();
    expect(spanAt("[x]{#id}")).toBeNull();
    expect(spanAt("[ ] tarea")).toBeNull();
    expect(spanAt("[sin cierre{.red}")).toBeNull();
  });
});

describe("note markdown", () => {
  it("keeps plain text notes as they were: each newline is a line", () => {
    const blocks = parseNote("Primera línea\nSegunda línea");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ t: "p", runs: [{ text: "Primera línea" }, { br: true }, { text: "Segunda línea" }] });
  });

  it("reads headings, marks, links and colour", () => {
    const [h, p] = parseNote("## Título\n\n**negrita** *cursiva* ~~tachado~~ `código` [enlace](https://example.com) [rojo]{.red .bg-yellow}");
    expect(h).toMatchObject({ t: "h", level: 2 });
    expect(p.t === "p" && p.runs).toEqual([
      { text: "negrita", bold: true },
      { text: " " },
      { text: "cursiva", italic: true },
      { text: " " },
      { text: "tachado", strike: true },
      { text: " " },
      { text: "código", code: true },
      { text: " " },
      { text: "enlace", href: "https://example.com" },
      { text: " " },
      { text: "rojo", color: "red", bg: "yellow" },
    ]);
  });

  it("refuses links other than http, https and mailto", () => {
    const [p] = parseNote("[x](javascript:alert(1)) [y](file:///etc/passwd)");
    expect(JSON.stringify(p)).not.toContain("href");
  });

  it("never renders raw HTML", () => {
    const src = '<img src="https://example.com/a.png"><script>x</script>';
    const blocks = parseNote(src);
    expect(blocks.map((b) => b.t)).toEqual(["p"]);
    expect(plainText(src)).toBe(src);
  });

  it("reads lists, task lists with their source line, quotes, code and tables", () => {
    const blocks = parseNote("- uno\n  - dos\n1. primero\n\n- [ ] pendiente\n- [x] hecha\n\n> cita\n\n```\nselect 1\n```\n\n| a | b |\n|:-:|--:|\n| 1 | 2 |");
    expect(blocks.map((b) => b.t)).toEqual(["li", "li", "li", "li", "li", "p", "code", "table"]);
    expect(blocks[1]).toMatchObject({ depth: 1, marker: "◦" });
    expect(blocks[2]).toMatchObject({ marker: "1." });
    expect(blocks[3]).toMatchObject({ check: { done: false, line: 4 }, runs: [{ text: "pendiente" }] });
    expect(blocks[4]).toMatchObject({ check: { done: true, line: 5 } });
    expect(blocks[5]).toMatchObject({ quote: 1 });
    expect(blocks[6]).toMatchObject({ text: "select 1" });
    expect(blocks[7]).toMatchObject({ t: "table", align: ["center", "right"], rows: [[[{ text: "1" }], [{ text: "2" }]]] });
  });

  it("puts images in their own blocks and lists the board images", () => {
    const text = "Antes ![plano](asset:0123456789abcdef0123456789abcdef.png) después\n\n![foto](https://example.com/x.png)";
    expect(parseNote(text).map((b) => b.t)).toEqual(["p", "img", "p", "img"]);
    expect(noteAssets(text)).toEqual(["0123456789abcdef0123456789abcdef.png"]);
  });

  it("toggles one task by its line", () => {
    const text = "Compras\n- [ ] pan\n- [x] leche";
    expect(toggleTask(text, 1)).toBe("Compras\n- [x] pan\n- [x] leche");
    expect(toggleTask(text, 2)).toBe("Compras\n- [ ] pan\n- [ ] leche");
    expect(toggleTask(text, 0)).toBe(text);
  });

  it("gives plain text without markers", () => {
    expect(plainText("# Plan\n\n- [ ] **llamar** a [ventas]{.blue}")).toBe("Plan\nllamar a ventas");
  });
});

describe("note style", () => {
  it("falls back to the defaults for unknown values", () => {
    expect(noteStyle({})).toEqual(DEFAULT_STYLE);
    expect(noteStyle({ background: "yellow", font: "serif", size: "large", align: "center" })).toEqual({ background: "yellow", font: "serif", size: "large", align: "center" });
    expect(noteStyle({ background: "#ff0000", font: "Comic Sans" })).toEqual(DEFAULT_STYLE);
  });
});

describe("note layout", () => {
  it("wraps words in the card width and cuts with an ellipsis", () => {
    const l = layoutNote(parseNote("uno dos tres cuatro cinco seis siete ocho nueve diez"), DEFAULT_STYLE, 120, 64, measure, noImages);
    expect(l.cut).toBe(true);
    const t = texts(l.items);
    expect(t.at(-1)).toBe("…");
    expect(l.items.every((i) => i.k !== "text" || i.x + i.w <= 120 - 14 + 0.01)).toBe(true);
  });

  it("splits a word longer than the line", () => {
    const l = layoutNote(parseNote("a".repeat(40)), DEFAULT_STYLE, 120, 400, measure, noImages);
    expect(texts(l.items).length).toBeGreaterThan(1);
    expect(l.cut).toBe(false);
  });

  it("keeps a number and its % sign on one line", () => {
    const items = layoutNote(parseNote("Meta: 85 %."), DEFAULT_STYLE, 91, 200, measure, noImages).items;
    const y = (s: string) => items.find((i) => i.k === "text" && i.text.includes(s))?.y;
    expect(y("%")).toBeDefined();
    expect(y("%")).toBe(y("85"));
  });

  it("centres and right-aligns lines", () => {
    const at = (align: "left" | "center" | "right") => (layoutNote(parseNote("hola"), { ...DEFAULT_STYLE, align }, 220, 140, measure, noImages).items[0] as { x: number }).x;
    expect(at("left")).toBe(14);
    expect(at("center")).toBeCloseTo(14 + (192 - 28) / 2);
    expect(at("right")).toBeCloseTo(14 + 192 - 28);
  });

  it("records links and task boxes to click", () => {
    const l = layoutNote(parseNote("[sitio](https://example.com)\n\n- [ ] tarea"), DEFAULT_STYLE, 220, 140, measure, noImages);
    expect(l.links).toEqual([expect.objectContaining({ href: "https://example.com" })]);
    expect(l.checks).toEqual([expect.objectContaining({ line: 2 })]);
  });

  it("shows a remote image as a link and never as a picture", () => {
    const l = layoutNote(parseNote("![logo](https://example.com/logo.png)"), DEFAULT_STYLE, 260, 140, measure, noImages);
    expect(l.items.some((i) => i.k === "img")).toBe(false);
    expect(texts(l.items).join(" ")).toContain("Imagen: logo");
    expect(l.links[0].href).toBe("https://example.com/logo.png");
  });

  it("sizes a board image to the card and keeps a placeholder until it loads", () => {
    const blocks = parseNote("![](asset:0123456789abcdef0123456789abcdef.png)");
    const loaded = layoutNote(blocks, DEFAULT_STYLE, 220, 400, measure, () => ({ w: 600, h: 300 }));
    expect(loaded.items[0]).toMatchObject({ k: "img", w: 192, h: 96 });
    const loading = layoutNote(blocks, DEFAULT_STYLE, 220, 400, measure, noImages);
    expect(loading.items[0]).toMatchObject({ k: "missing" });
  });

  it("uses larger type for headings and the note size", () => {
    const px = (style = DEFAULT_STYLE, text = "x") => (layoutNote(parseNote(text), style, 220, 400, measure, noImages).items.find((i) => i.k === "text") as { px: number }).px;
    expect(px(DEFAULT_STYLE, "# x")).toBe(21);
    expect(px({ ...DEFAULT_STYLE, size: "large" })).toBe(17);
  });
});

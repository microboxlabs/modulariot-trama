import { describe, expect, it } from "vitest";
import { emptyBoard, noteNode } from "../board/document";
import type { QueryState } from "../live/client";
import { nodeLabel, snapshotArea, withLastRows } from "./exporter";
import { exportFont, faceOf } from "./fonts";
import { encodePng, pixelsPerMetre } from "./png";
import { BASE_DPI, PNG_LIMITS, pngScale } from "./render";
import { fileName, numbered } from "./save";
import { parseColor, parseFont, SvgContext, type TextMeasure } from "./svg";

const measure: TextMeasure = {
  measure: (_font, text) => ({ width: text.length * 6 }) as TextMetrics,
  shift: (_font, baseline) => (baseline === "top" ? 10 : 0),
};

const svgOf = (draw: (ctx: SvgContext) => void) => {
  const ctx = new SvgContext(100, 50, measure);
  draw(ctx);
  return ctx.document(new Map());
};

describe("parseColor", () => {
  it("reads hex, rgba and transparent", () => {
    expect(parseColor("#abc")).toEqual({ color: "#aabbcc", alpha: 1 });
    expect(parseColor("#11223380").alpha).toBeCloseTo(0.5, 2);
    expect(parseColor("rgba(255, 0, 10, 0.25)")).toEqual({ color: "#ff000a", alpha: 0.25 });
    expect(parseColor("transparent").alpha).toBe(0);
  });
});

describe("parseFont", () => {
  it("splits a canvas font into SVG attributes", () => {
    expect(parseFont('italic 600 13.5px "Inter", sans-serif')).toEqual({ family: '"Inter", sans-serif', size: 13.5, weight: "600", style: "italic" });
    expect(parseFont("bold 12px/1.2 serif")).toMatchObject({ size: 12, weight: "700", style: "normal" });
  });
});

describe("SvgContext", () => {
  it("writes rectangles in root coordinates after transforms", () => {
    const svg = svgOf((ctx) => {
      ctx.translate(10, 5);
      ctx.scale(2, 2);
      ctx.fillStyle = "rgba(0, 128, 0, 0.5)";
      ctx.fillRect(1, 1, 4, 3);
    });
    expect(svg).toMatch(/^<svg [^>]*width="100" height="50"/);
    expect(svg).toContain('fill="#008000"');
    expect(svg).toContain('fill-opacity="0.5"');
    expect(svg).toMatch(/M\s*12[ ,]7/);
  });

  it("keeps text as text, on the alphabetic baseline", () => {
    const ctx = new SvgContext(100, 50, measure);
    ctx.font = "bold 14px sans-serif";
    ctx.textBaseline = "top";
    ctx.fillText("Ñuñoa & <b>", 4, 6);
    const svg = ctx.document(new Map());
    expect(svg).toMatch(/<text[^>]* y="16"[^>]*>Ñuñoa &amp; &lt;b&gt;<\/text>/);
    expect(ctx.fonts.get("bold 14px sans-serif")).toEqual(new Set("Ñuñoa & <b>"));
  });

  it("clips the elements drawn inside a clip", () => {
    const svg = svgOf((ctx) => {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, 20, 20);
      ctx.clip();
      ctx.beginPath();
      ctx.arc(10, 10, 15, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
      ctx.fillRect(50, 0, 5, 5);
    });
    expect(svg).toContain("<clipPath");
    expect(svg.match(/clip-path=/g)).toHaveLength(1);
    expect(svg).toContain("C25 18.284");
  });
});

async function* stripsOf(rows: Uint8ClampedArray[]) {
  yield* rows;
}

describe("encodePng", () => {
  it("writes RGB rows and the DPI", async () => {
    const red = new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 255]);
    const bytes = await encodePng(2, 2, 192, stripsOf([red, red]));
    expect([...bytes.slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    const chunks = new Map<string, Uint8Array>();
    const idat: Uint8Array[] = [];
    for (let at = 8; at < bytes.length; ) {
      const length = view.getUint32(at);
      const type = String.fromCodePoint(...bytes.slice(at + 4, at + 8));
      const data = bytes.slice(at + 8, at + 8 + length);
      if (type === "IDAT") idat.push(data);
      else chunks.set(type, data);
      at += 12 + length;
    }
    const ihdr = new DataView(chunks.get("IHDR")!.buffer);
    expect([ihdr.getUint32(0), ihdr.getUint32(4), ihdr.getUint8(8), ihdr.getUint8(9)]).toEqual([2, 2, 8, 2]);
    expect(new DataView(chunks.get("pHYs")!.buffer).getUint32(0)).toBe(pixelsPerMetre(192));
    expect(chunks.has("IEND")).toBe(true);
    const raw = new Uint8Array(await new Response(new Blob(idat as BlobPart[]).stream().pipeThrough(new DecompressionStream("deflate"))).arrayBuffer());
    expect(raw).toHaveLength(2 * (1 + 2 * 3));
    expect([...raw.subarray(1, 7)]).toEqual([255, 0, 0, 0, 0, 255]);
  });
});

describe("pngScale", () => {
  it("turns DPI into a scale over 96", () => {
    expect(pngScale({ width: 1000, height: 800 }, { dpi: 300 })).toEqual({ scale: 300 / BASE_DPI, reduced: false });
  });

  it("reduces a board that would pass the limits", () => {
    const { scale, reduced } = pngScale({ width: 10_000, height: 3000 }, { scale: 4 });
    expect(reduced).toBe(true);
    expect(10_000 * scale).toBeLessThanOrEqual(PNG_LIMITS.side);
    expect(10_000 * scale * 3000 * scale).toBeLessThanOrEqual(PNG_LIMITS.pixels + 1);
  });
});

describe("fonts", () => {
  it("maps the drawing code's families to the export faces", () => {
    expect(faceOf('"JetBrains Mono", ui-monospace, monospace')).toBe("mono");
    expect(faceOf('"Source Serif 4", Georgia, serif')).toBe("serif");
    expect(faceOf("Inter, system-ui, sans-serif")).toBe("sans");
    expect(exportFont("600 12px Inter, sans-serif")).toBe('600 12px "Trama Export Sans", sans-serif');
  });
});

describe("file names", () => {
  it("removes characters file systems refuse and numbers repeats", () => {
    expect(fileName('Ventas: 2026/Q1 "final"', "png")).toBe("Ventas 2026 Q1 final.png");
    expect(fileName("  ..  ", "svg")).toBe("Pizarra.svg");
    expect(numbered("Pizarra.png", 1)).toBe("Pizarra.png");
    expect(numbered("Pizarra.png", 3)).toBe("Pizarra (3).png");
  });
});

describe("nodeLabel", () => {
  it("names a note by its first line without markdown", () => {
    const doc = emptyBoard();
    const n = noteNode(0, 0, 1);
    n.spec.text = "# **Hallazgos** del mes\n\nmás texto";
    doc.nodes[n.id] = n;
    expect(nodeLabel(doc, n.id)).toBe("Hallazgos del mes");
    expect(nodeLabel(doc, "missing")).toBe("Nodo");
  });
});

describe("snapshotArea", () => {
  it("frames every node with space around, or the region asked for, at 2 pixels a unit at most", () => {
    const doc = emptyBoard();
    for (const [x, y] of [[0, 0], [2500, 400]]) {
      const n = noteNode(x, y, 1);
      doc.nodes[n.id] = { ...n, x, y, w: 300, h: 160 };
    }
    expect(snapshotArea(doc)).toEqual({ area: { x: -40, y: -40, w: 2880, h: 640 }, scale: 1400 / 2880 });
    expect(snapshotArea(doc, { x: 0, y: 0, w: 300, h: 160 }, 2048)).toEqual({ area: { x: 0, y: 0, w: 300, h: 160 }, scale: 2 });
    expect(snapshotArea(emptyBoard()).area).toEqual({ x: -400, y: -300, w: 800, h: 600 });
  });
});

describe("withLastRows", () => {
  it("takes the last rows for a query the window holds no rows of", () => {
    const state = (status: QueryState["status"], rows?: number): QueryState => ({
      key: "k", status, paused: false, everySeconds: 60, timeoutSeconds: 20, origin: "none",
      ...(rows === undefined ? {} : { reading: { columns: ["a"], rows: Array.from({ length: rows }, () => ({ a: 1 })), at: "2026-01-01T00:00:00Z", rowCount: rows, truncated: false } }),
    });
    const window = { a: state("vivo", 3), b: state("cargando"), c: state("falta_conexion") };
    const last = { a: state("atrasado", 9), b: state("atrasado", 5) };
    const live = withLastRows({ state: (id) => window[id as keyof typeof window] }, { state: (id) => last[id as keyof typeof last] });
    expect(live.state("a")).toBe(window.a);
    expect(live.state("b")).toBe(last.b);
    expect(live.state("c")).toBe(window.c);
    expect(withLastRows(null, { state: () => last.a }).state("a")).toBe(last.a);
  });
});

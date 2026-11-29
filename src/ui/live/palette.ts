import { KINDS, parseSpec, type AnyKind } from "../../board/kinds";
import type { Frame } from "../../board/kinds/types";
import { noteLines, PAD_TOP, PAD_X, LINE_H, FONT_PX } from "../../board/paint";
import { drawQueryNode, READABLE_K } from "../../board/querynode";
import { emptyQuery } from "../../board/query";
import { THEME } from "../../theme";

/** One thing the palette can add: a view kind, a note or a query node alone. */
export interface PaletteEntry {
  id: string;
  label: string;
  description: string;
  category: string;
  keywords: string;
  /** A view of a query; false for a note or a query alone. */
  view: boolean;
  /** World size the preview shows. */
  size: { w: number; h: number };
  draw(ctx: CanvasRenderingContext2D, scale: number): void;
}

export const NOTE_ID = "note";
export const QUERY_ID = "query";

const SAMPLE_NOTE = "Revisar la carga de la sala 3 antes del turno de noche";

function drawNote(ctx: CanvasRenderingContext2D) {
  const { lines } = noteLines(ctx, SAMPLE_NOTE, 220, 140);
  ctx.fillStyle = THEME.noteInk;
  ctx.textBaseline = "top";
  lines.forEach((line, i) => ctx.fillText(line, PAD_X, PAD_TOP + i * LINE_H + (LINE_H - FONT_PX) / 2 - 1));
}

function drawQuery(ctx: CanvasRenderingContext2D, scale: number) {
  const query = { ...emptyQuery("muestra", "SQL"), statement: "select ts, valor\nfrom lecturas\norder by ts", title: "Lecturas por minuto" };
  drawQueryNode(ctx, {
    w: 280, h: 56, px: 1 / scale, k: Math.max(scale, READABLE_K), t: 0, reduced: true, expanded: false, query,
    connection: { name: "Sensores", type: "POSTGRESQL" }, status: "vivo", now: 0,
    state: { key: "", status: "vivo", paused: false, everySeconds: 30, origin: "live" },
  });
}

const models = new Map<string, { model: unknown; spec: Record<string, unknown> }>();

/** One model per kind, built from its sample on first use. */
function sampleOf(k: AnyKind) {
  let m = models.get(k.id);
  if (!m) {
    const { reading, spec } = k.sample();
    const parsed = parseSpec(k.id, spec);
    const s = "spec" in parsed ? parsed.spec : spec;
    m = { model: k.update(null, reading, s, -Infinity), spec: s };
    models.set(k.id, m);
  }
  return m;
}

function drawKind(k: AnyKind, ctx: CanvasRenderingContext2D, scale: number) {
  const { model, spec } = sampleOf(k);
  const { w, h } = k.size;
  const frame: Frame = { w, h, body: { x: 0, y: 0, w, h }, px: 1 / scale, lod: "far", t: 1e6, dt: 0, reduced: true, hover: null };
  k.draw(ctx, model, spec, frame);
}

export const PALETTE: PaletteEntry[] = [
  { id: QUERY_ID, label: "Consulta", description: "Una consulta sola, sin vista", category: "Consulta", keywords: "sql query consulta datos", view: false, size: { w: 280, h: 56 }, draw: drawQuery },
  ...KINDS.map((k) => ({ id: k.id, label: k.label, description: k.description, category: k.category, keywords: `${k.id} ${k.category}`, view: true, size: k.size, draw: (ctx: CanvasRenderingContext2D, scale: number) => drawKind(k, ctx, scale) })),
  { id: NOTE_ID, label: "Nota", description: "Texto libre en una tarjeta", category: "Texto", keywords: "nota texto note", view: false, size: { w: 220, h: 140 }, draw: drawNote },
];

/** Entries grouped by category, in order of first appearance. */
export function grouped(entries: PaletteEntry[]): PaletteEntry[] {
  const order = [...new Set(entries.map((e) => e.category))];
  return order.flatMap((c) => entries.filter((e) => e.category === c));
}

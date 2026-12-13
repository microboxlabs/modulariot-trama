import { implOf, KINDS, parseSpec, type AnyInfo, type AnyKind } from "../../board/kinds";
import type { Frame } from "../../board/kinds/types";
import { noteLines, PAD_TOP, PAD_X, LINE_H, FONT_PX } from "../../board/paint";
import { drawQueryNode, READABLE_K } from "../../board/querynode";
import { emptyQuery } from "../../board/query";
import { THEME } from "../../theme";
import { FILTER_SIZE, type FilterSpec } from "../../board/filter";
import { drawFilterNode } from "../../board/filternode";
import { platformConfigured } from "../../platform/config";
import { geoTemplate, GEO_TEMPLATE_ID } from "../../platform/template";
import { platformAnswer, shape } from "../../dashboard/simulatedPlatform";
import type { Reading } from "../../live/data";
import { isLive } from "../../board/document";
import { PREP_SIZE, prepNode, type PrepKind, type PrepSpec } from "../../board/prep";
import { drawPrepNode } from "../../board/prepnode";
import type { NodeState } from "../../prep/types";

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
  /** Notes and queries: drawn at `size`, scaled by `scale`. */
  draw?(ctx: CanvasRenderingContext2D, scale: number): void;
  /** Views: drawn to fill a preview of `area` CSS pixels; with `t` they animate. */
  fill?(ctx: CanvasRenderingContext2D, area: { w: number; h: number }, t?: { t: number; dt: number }): boolean;
  /** Moves the preview to its next sample reading; only views have it. */
  advance?(t: number): void;
  /** The prep node kind it adds. */
  prep?: PrepKind;
}

export const NOTE_ID = "note";
export const QUERY_ID = "query";
export const FILTER_ID = "filter";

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

const PREP_SAMPLES: Record<PrepKind, { spec: PrepSpec; state: NodeState; inputs: number }> = {
  source: {
    spec: { name: "viajes", title: "Viajes del mes", origin: { type: "file", sheet: "Viajes" } },
    state: { status: "done", quality: "complete", rowsOut: 9243, load: { id: "l", file: "viajes.xlsx" }, columns: [1, 0.97, 1, 1, 0.99, 1, 0.96, 1, 0.88, 1, 0.41, 1].map((complete, i) => ({ name: `c${i}`, type: "text" as const, complete })) },
    inputs: 0,
  },
  step: {
    spec: { name: "viajes_unidos", title: "Unir viajes con recepciones", technique: "join", says: "A cada viaje le agrega la recepción del mismo camión en las 12 horas siguientes.", language: "sql", code: "" },
    state: { status: "done", rowsOut: 8931, checks: [{ ok: true, failing: 0 }, { ok: true, failing: 0 }] },
    inputs: 2,
  },
  table: {
    spec: { name: "viajes_con_retorno", description: "Un viaje por fila, con su recepción y las horas que pasaron hasta ella." },
    state: { status: "done", quality: "complete", rowsOut: 8931, columns: Array.from({ length: 14 }, (_, i) => ({ name: `c${i}`, type: "text" as const, complete: 1 })) },
    inputs: 1,
  },
};

/** A prep node of `kind` with sample rows, as the board draws it. */
function drawPrep(kind: PrepKind, ctx: CanvasRenderingContext2D, scale: number) {
  const { spec, state, inputs } = PREP_SAMPLES[kind];
  const size = PREP_SIZE[kind];
  const now = Date.now();
  drawPrepNode(ctx, {
    ...size, px: 1 / scale, k: Math.max(scale, READABLE_K), t: 0, now, reduced: true, expanded: false, node: prepNode(kind, spec, 0, 0, 0),
    state: { ...state, at: new Date(now).toISOString() }, changedAt: -Infinity, inputs,
  });
}

const prepEntry = (kind: PrepKind, label: string, description: string, keywords: string): PaletteEntry => ({
  id: `prep-${kind}`, label, description, category: "Preparación de datos", keywords, view: false, size: PREP_SIZE[kind], prep: kind, draw: (ctx, scale) => drawPrep(kind, ctx, scale),
});

const FILTER_SAMPLE: FilterSpec = { conditions: [{ op: "contains", column: "unidad", value: "C-2", label: "Unidad" }, { op: "state", states: ["critico", "aviso"] }], text: "" };
let filterStep = 0;

/** A filter node over the map's sample rows; its count moves with the sample. */
function drawFilter(ctx: CanvasRenderingContext2D, area: { w: number; h: number }): boolean {
  const size = FILTER_SIZE;
  const scale = Math.min((area.w - 24) / size.w, (area.h - 20) / size.h);
  ctx.translate((area.w - size.w * scale) / 2, (area.h - size.h * scale) / 2);
  ctx.scale(scale, scale);
  ctx.beginPath();
  ctx.roundRect(0, 0, size.w, size.h, 12);
  ctx.fillStyle = THEME.card;
  ctx.fill();
  ctx.lineWidth = 1 / scale;
  ctx.strokeStyle = `rgba(${THEME.strokeRgb},0.14)`;
  ctx.stroke();
  const received = 480 + (filterStep % 5) * 3;
  const kept = 6 + ((filterStep * 7) % 5);
  const rows = (n: number) => Array.from({ length: n }, () => ({}));
  const input = { columns: [], rows: rows(received), at: "", rowCount: received, truncated: false };
  drawFilterNode(ctx, { ...size, px: 1 / scale, k: 1, spec: FILTER_SAMPLE, input, root: input, output: { ...input, rows: rows(kept), rowCount: kept }, status: "vivo", unbound: false, chips: true });
  return false;
}

interface Sample {
  model: unknown;
  spec: Record<string, unknown>;
  step: number;
}

const samples = new Map<string, Sample>();

type SampleOf = (step: number) => { reading: Reading; spec: Record<string, unknown> };

/** One model per kind (or template), built from its sample on first use. */
function sampleOf(k: AnyKind, id = k.id, sample: SampleOf = k.sample): Sample {
  let m = samples.get(id);
  if (!m) {
    const { reading, spec } = sample(0);
    const parsed = parseSpec(k.id, spec);
    const s = "spec" in parsed ? parsed.spec : spec;
    m = { model: k.update(null, reading, s, -Infinity), spec: s, step: 0 };
    samples.set(id, m);
  }
  return m;
}

/** Feeds the kind's next sample reading at `t` seconds, so the preview moves like a live view. */
function advanceKind(info: AnyInfo, t: number, id = info.id, sample?: SampleOf) {
  const k = implOf(info.id);
  if (!k) return;
  const m = sampleOf(k, id, sample);
  m.step++;
  m.model = k.update(m.model, (sample ?? k.sample)(m.step).reading, m.spec, t);
}

/** Width in world units a view preview is laid out at; the preview scales it to the card. */
const PREVIEW_WORLD_W = 300;

/** Draws the sample filling a `w` × `h` preview; with `t` it animates and returns true while it moves. */
function drawKind(info: AnyInfo, ctx: CanvasRenderingContext2D, area: { w: number; h: number }, t?: { t: number; dt: number }, id = info.id, sample?: SampleOf): boolean {
  const k = implOf(info.id);
  if (!k) {
    ctx.fillStyle = `rgba(${THEME.strokeRgb},0.06)`;
    for (let i = 0; i < 3; i++) ctx.fillRect(14, 16 + i * (area.h - 32) / 3, (area.w - 28) * (0.8 - i * 0.2), (area.h - 32) / 6);
    return false;
  }
  const { model, spec } = sampleOf(k, id, sample);
  const scale = area.w / PREVIEW_WORLD_W;
  const w = PREVIEW_WORLD_W;
  const h = area.h / scale;
  ctx.scale(scale, scale);
  const frame: Frame = { w, h, body: { x: 0, y: 0, w, h }, px: 1 / scale, lod: "near", t: t?.t ?? 1e6, dt: t?.dt ?? 0, reduced: !t, hover: null };
  return k.draw(ctx, model, spec, frame);
}

const mapKind = KINDS.find((k) => k.id === "map");

const GEO_START = Date.parse("2026-11-30T12:00:00Z");

/** The template's map over the simulated platform's fleet. */
const geoSample: SampleOf = (step) => {
  const rows = shape(platformAnswer(["control-tower", "map", "positions"], GEO_START + step * 10_000));
  const reading = { columns: [...new Set(rows.flatMap((r) => Object.keys(r)))], rows, at: new Date(GEO_START).toISOString(), rowCount: rows.length, truncated: false } as Reading;
  const map = geoTemplate(0, 0, 0).nodes.filter(isLive).find((n) => n.view.kind === "map");
  return { reading, spec: { ...map?.view.spec, label: "", trail: 0 } };
};

/** Ready-made groups of nodes; only in a build with a ModularIoT platform. */
const TEMPLATES: PaletteEntry[] = platformConfigured() && mapKind
  ? [{
      id: GEO_TEMPLATE_ID,
      label: "Vista geográfica",
      description: "La flota de tu organización en un mapa, con la ficha de cada unidad y una tabla",
      category: "Plantillas",
      keywords: "flota mapa geográfica posiciones plantilla organización",
      view: false,
      size: mapKind.size,
      fill: (ctx, area, t) => drawKind(mapKind, ctx, area, t, GEO_TEMPLATE_ID, geoSample),
      advance: (t) => advanceKind(mapKind, t, GEO_TEMPLATE_ID, geoSample),
    }]
  : [];

export const PALETTE: PaletteEntry[] = [
  ...TEMPLATES,
  { id: QUERY_ID, label: "Consulta", description: "Una consulta sola, sin vista", category: "Consulta", keywords: "sql query consulta datos", view: false, size: { w: 280, h: 56 }, draw: drawQuery },
  { id: FILTER_ID, label: "Filtro", description: "Deja pasar a las vistas solo las filas que cumplen sus condiciones", category: "Consulta", keywords: "filtro filtrar buscar patente condición", view: false, size: FILTER_SIZE, fill: drawFilter, advance: () => filterStep++ },
  ...KINDS.map((k) => ({ id: k.id, label: k.label, description: k.description, category: k.category, keywords: `${k.id} ${k.category}`, view: true, size: k.size, fill: (ctx: CanvasRenderingContext2D, area: { w: number; h: number }, t?: { t: number; dt: number }) => drawKind(k, ctx, area, t), advance: (t: number) => advanceKind(k, t) })),
  prepEntry("source", "Fuente", "Un archivo o una consulta que entra a la preparación", "fuente archivo excel csv hoja preparación datos"),
  prepEntry("step", "Paso", "Limpia, une, agrupa o calcula las filas que recibe", "paso limpiar unir agrupar calcular preparación"),
  prepEntry("table", "Tabla", "El resultado de la preparación, que las pizarras leen", "tabla resultado publicar preparación"),
  { id: NOTE_ID, label: "Nota", description: "Texto libre en una tarjeta", category: "Texto", keywords: "nota texto note", view: false, size: { w: 220, h: 140 }, draw: drawNote },
];

/** Entries grouped by category, in order of first appearance. */
export function grouped(entries: PaletteEntry[]): PaletteEntry[] {
  const order = [...new Set(entries.map((e) => e.category))];
  return order.flatMap((c) => entries.filter((e) => e.category === c));
}

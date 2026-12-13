// Painters of the three prep nodes (Fuente, Paso, Tabla): card content at three levels of detail.
import type { NodeState } from "../prep/types";
import type { ReaderLook } from "../prep/miniatures";
import { THEME } from "../theme";
import { withAlpha } from "./kinds/color";
import { fit, font } from "./kinds/draw";
import { dayMonth, hm, num } from "./kinds/format";
import { prepName, prepSpecOf, type PrepNode, type SourceSpec, type StepSpec, type TableSpec } from "./prep";
import { FUNNEL_ICON } from "./filternode";
import { hatch, hatchSwatch } from "./hatch";
import { READABLE_K } from "./querynode";
import { errorText } from "../prep/errors";
import { svgPath } from "./svgpath";

export const PREP_HEAD_H = 56;
/** A done node keeps its green dot this long, in ms. */
export const DONE_DOT_MS = 2000;
const STRIP_MAX = 40;

export type PrepLevel = "near" | "far" | "tiny";

/** Near at the zoom an open query shows its editor; tiny where 12-unit text is under 4 px. */
export function prepLevel(k: number): PrepLevel {
  if (k * 12 < 4) return "tiny";
  return k < READABLE_K ? "far" : "near";
}

export interface PrepLook {
  w: number;
  h: number;
  px: number;
  k: number;
  /** Seconds, for pulses. */
  t: number;
  /** Milliseconds since the epoch, for ages and running seconds. */
  now: number;
  reduced: boolean;
  expanded: boolean;
  node: PrepNode;
  state: NodeState | undefined;
  /** When the state's status last changed, in ms; -Infinity when it has not changed since the board opened. */
  changedAt: number;
  /** Prep nodes that feed it. */
  inputs: number;
  /** A query source's connection: its name and logo; null when the query node or its connection is missing. */
  connection?: { name: string; logo: CanvasImageSource | null } | null;
  /** The data engine is missing; `progress` in [0, 1] while it downloads. */
  engine?: { bytes: number; progress: number | null };
  /** The boards that read a table, with their pictures. */
  readers?: ReaderLook[];
}

export type GlyphName = "sheet" | "file" | "database" | "table" | StepSpec["technique"];

const GLYPHS: Record<GlyphName, string> = {
  sheet: "M3.4 2.3h9.2a1.7 1.7 0 0 1 1.7 1.7v8a1.7 1.7 0 0 1-1.7 1.7H3.4A1.7 1.7 0 0 1 1.7 12V4a1.7 1.7 0 0 1 1.7-1.7ZM1.7 6.3h12.6M1.7 10.3h12.6M6.3 6.3v7.4",
  file: "M3.4 1.7h6.3l2.9 2.9v9.7H3.4ZM9.7 1.7v2.9h2.9M5.7 8h4.6M5.7 10.9h4.6",
  database: "M2.9 4a5.1 2.1 0 1 0 10.2 0a5.1 2.1 0 1 0-10.2 0ZM2.9 4v8c0 1.15 2.3 2.1 5.1 2.1s5.1-.95 5.1-2.1V4M2.9 8c0 1.15 2.3 2.1 5.1 2.1s5.1-.95 5.1-2.1",
  table: "M3.4 2.3h9.2a1.7 1.7 0 0 1 1.7 1.7v8a1.7 1.7 0 0 1-1.7 1.7H3.4A1.7 1.7 0 0 1 1.7 12V4a1.7 1.7 0 0 1 1.7-1.7ZM1.7 6.3h12.6M6.3 6.3v7.4M10.3 6.3v7.4",
  clean: "M8 1.7 9.4 6.6 14.3 8 9.4 9.4 8 14.3 6.6 9.4 1.7 8 6.6 6.6Z",
  join: "M1.8 8a4.1 4.1 0 1 0 8.2 0a4.1 4.1 0 1 0-8.2 0ZM6 8a4.1 4.1 0 1 0 8.2 0a4.1 4.1 0 1 0-8.2 0Z",
  stack: "M8 2.2 14 5.2 8 8.2 2 5.2ZM2 8.2l6 3 6-3M2 11.2l6 3 6-3",
  group: "M2 2.5h3.5V6H2ZM2 10h3.5v3.5H2ZM10.5 6.3H14v3.4h-3.5ZM5.5 4.2H7c.8 0 1.2.4 1.2 1.2v5.2c0 .8-.4 1.2-1.2 1.2H5.5M8.2 8h2.3",
  compute: "M12.6 2.9H4L8.6 8l-4.6 5.1h8.6",
  filter: FUNNEL_ICON,
  reshape: "M2 2.5h5v5H2ZM9 8.5h5v5H9ZM9.5 3h2a2.5 2.5 0 0 1 2.5 2.5V7M12.3 5.3 14 7l1.7-1.7M6.5 13h-2A2.5 2.5 0 0 1 2 10.5V9M.3 10.7 2 9l1.7 1.7",
  map: "M2.3 5.1h10.3M10.3 2.9l2.3 2.2-2.3 2.3M13.7 10.9H3.4M5.7 8.6l-2.3 2.3 2.3 2.3",
  program: "M5.7 4 2.1 8l3.6 4M10.3 4l3.6 4-3.6 4",
};
const TABLE_HEAD = "M3.4 2.3h9.2a1.7 1.7 0 0 1 1.7 1.7v2.3H1.7V4a1.7 1.7 0 0 1 1.7-1.7Z";

const paths = new Map<string, Path2D | null>();
function path(d: string): Path2D | null {
  let p = paths.get(d);
  if (p === undefined) {
    p = svgPath(d);
    paths.set(d, p);
  }
  return p;
}

export const TECHNIQUE: Record<StepSpec["technique"], string> = {
  clean: "Limpiar",
  join: "Unir",
  stack: "Apilar",
  group: "Agrupar",
  compute: "Calcular",
  filter: "Filtrar",
  reshape: "Reorganizar",
  map: "Equivalencias",
  program: "Programa",
};

const plural = (n: number, one: string, many: string) => `${num(n)} ${n === 1 ? one : many}`;
export const rowsText = (n: number) => plural(n, "fila", "filas");

/** "hoy 14:02", "ayer 09:10" or "12 dic 14:02". */
export function whenText(iso: string | undefined, now: number): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const day = (x: Date) => `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`;
  const today = new Date(now);
  const yesterday = new Date(now - 86_400_000);
  if (day(d) === day(today)) return `hoy ${hm(d)}`;
  if (day(d) === day(yesterday)) return `ayer ${hm(d)}`;
  return `${dayMonth(d).trim()} ${hm(d)}`;
}

const seconds = (l: Pick<PrepLook, "changedAt" | "now">) => (Number.isFinite(l.changedAt) ? ` ${num(Math.max(1, Math.round((l.now - l.changedAt) / 1000)))} s` : "");

export function qualityWord(s: NodeState | undefined): string | null {
  if (s?.quality === "example") return "Ejemplo";
  return s?.quality === "sample" ? "Muestra" : null;
}

const fileOf = (l: PrepLook) => l.state?.load?.file;

/** The source's glyph: the connection's logo for a query source (drawn apart), else its file type. */
export function glyphOf(l: Pick<PrepLook, "node" | "state">): GlyphName {
  const n = l.node;
  if (n.kind === "table") return "table";
  if (n.kind === "step") return prepSpecOf(n)?.technique ?? "program";
  const spec = prepSpecOf(n);
  if (spec?.origin.type === "query") return "database";
  const ext = l.state?.load?.file?.split(".").pop()?.toLowerCase();
  if (ext === "xlsx" || ext === "xls" || (!ext && spec?.origin.type === "file" && spec.origin.sheet)) return "sheet";
  return "file";
}

/** The engine body shows on a file source that has something to read and nothing read yet. */
export function showsEngine(l: Pick<PrepLook, "node" | "state" | "engine">): boolean {
  const s = l.state?.status;
  if (!l.engine || l.node.kind !== "source" || s === "waiting_file" || s === "done") return false;
  return prepSpecOf(l.node)?.origin.type === "file";
}

export const DOWNLOAD_BUTTON = { x: 14, y: 76, w: 86, h: 20 };

const inside = (p: { x: number; y: number }, b: { x: number; y: number; w: number; h: number }) => p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h;

/** The boxes of a table card's miniatures, in node coordinates. */
export function miniatureBoxes(l: Pick<PrepLook, "h" | "readers">): { x: number; y: number; w: number; h: number }[] {
  return (l.readers ?? []).slice(0, MAX_MINIATURES).map((_, i) => ({ x: 14 + i * 70, y: l.h - 12 - 40, w: 64, h: 40 }));
}

/** What a click at `p` (node coordinates) on a folded node at near zoom asks for: the engine download, or the board of a miniature. */
export function prepHit(l: Pick<PrepLook, "node" | "state" | "engine" | "k" | "expanded" | "h" | "readers">, p: { x: number; y: number }): "download" | { board: string } | null {
  if (l.expanded || prepLevel(l.k) !== "near") return null;
  if (l.node.kind === "table") {
    const i = miniatureBoxes(l).findIndex((b) => inside(p, b));
    return i < 0 ? null : { board: l.readers![i].id };
  }
  if (!showsEngine(l) || l.engine?.progress != null) return null;
  return inside(p, DOWNLOAD_BUTTON) ? "download" : null;
}

/** A source a dropped file loads into, ringed while a data file is dragged: one waiting for a file or holding example rows. */
export function takesFile(l: Pick<PrepLook, "node" | "state">): boolean {
  if (l.node.kind !== "source" || prepSpecOf(l.node)?.origin.type !== "file") return false;
  return l.state?.status === "waiting_file" || l.state?.quality === "example";
}

/** Room an open node keeps at the right of its header for the fold button. */
export const OPEN_RIGHT = 40;

/** How the card under a prep node looks: a waiting source is dashed and flat; a table has an ink border. */
export function prepCard(n: PrepNode, s: NodeState | undefined): { fill: string; shadow: boolean; border: { w: number; color: string; dash: number[] } | null } {
  if (n.kind === "source" && s?.status === "waiting_file") return { fill: withAlpha(THEME.card, 0.7), shadow: false, border: { w: 1.5, color: THEME.lineStrong, dash: [4, 3] } };
  if (n.kind === "table") return { fill: THEME.card, shadow: true, border: { w: 1.5, color: withAlpha(THEME.ink, 0.5), dash: [] } };
  return { fill: THEME.card, shadow: true, border: null };
}

type Dot = "ok" | "busy" | "load" | "ring" | "danger" | null;

function dotOf(l: PrepLook): Dot {
  const s = l.state;
  if (showsEngine(l) && l.engine?.progress != null) return "busy";
  if (!s) return null;
  if (s.status === "running") return l.node.kind === "source" ? "load" : "busy";
  if (s.status === "needs_review") return "ring";
  if (s.status === "error") return "danger";
  if (s.status === "done" && l.now - l.changedAt < DONE_DOT_MS) return "ok";
  return null;
}

/** The state dot; true while it pulses or waits to go out. */
function dotFill(d: Dot): string {
  if (d === "ok") return THEME.ok;
  if (d === "danger") return THEME.danger;
  return d === "load" ? THEME.faint : THEME.accent;
}

function drawDot(ctx: CanvasRenderingContext2D, l: PrepLook, x: number, y: number, r: number): boolean {
  const d = dotOf(l);
  if (!d) return false;
  const pulse = (d === "busy" || d === "load") && !l.reduced;
  ctx.save();
  if (pulse) ctx.globalAlpha *= 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(l.t * 5));
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  if (d === "ring") {
    ctx.strokeStyle = THEME.accent;
    ctx.lineWidth = Math.max(l.px * 1.5, r * 0.38);
    ctx.stroke();
  } else {
    ctx.fillStyle = dotFill(d);
    ctx.fill();
  }
  ctx.restore();
  return pulse || d === "ok";
}

function glyph(ctx: CanvasRenderingContext2D, l: PrepLook, x: number, y: number, box: number) {
  ctx.beginPath();
  ctx.roundRect(x, y, box, box, box * 0.3);
  ctx.fillStyle = THEME.panel;
  ctx.fill();
  ctx.strokeStyle = THEME.line;
  ctx.lineWidth = Math.max(l.px, 0.75);
  ctx.stroke();
  const size = box * 0.7;
  const at = (box - size) / 2;
  const logo = l.node.kind === "source" ? l.connection?.logo : null;
  if (logo) {
    ctx.drawImage(logo, x + at, y + at, size, size);
    return;
  }
  const name = glyphOf(l);
  const s = size / 16;
  ctx.save();
  ctx.translate(x + at, y + at);
  ctx.scale(s, s);
  if (name === "table") {
    const head = path(TABLE_HEAD);
    if (head) {
      ctx.fillStyle = withAlpha(THEME.muted, 0.25);
      ctx.fill(head);
    }
  }
  const p = path(GLYPHS[name]);
  if (p) {
    ctx.strokeStyle = THEME.muted;
    ctx.lineWidth = Math.max(1.2 / s, l.px / s);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.stroke(p);
  }
  ctx.restore();
}

/** Width of the quality chip of `word` at text size `size`; sets the chip's font. */
function chipWidth(ctx: CanvasRenderingContext2D, word: string, size: number): number {
  ctx.font = font(size, 500);
  const h = size * (18 / 10.5);
  return h * 0.22 + size * (10 / 10.5) + h * 0.28 + ctx.measureText(word).width + h * 0.39;
}

/** The quality chip: a hatch swatch and the word, `size` its text size. Returns its width. */
export function qualityChip(ctx: CanvasRenderingContext2D, word: string, x: number, cy: number, size: number, px: number): number {
  const w = chipWidth(ctx, word, size);
  const h = size * (18 / 10.5);
  const sw = size * (10 / 10.5);
  ctx.beginPath();
  ctx.roundRect(x, cy - h / 2, w, h, h / 2);
  ctx.fillStyle = withAlpha(THEME.accent, 0.12);
  ctx.fill();
  hatchSwatch(ctx, x + h * 0.22 + sw / 2, cy, sw / 2, px);
  ctx.fillStyle = THEME.accentText;
  ctx.textBaseline = "middle";
  ctx.fillText(word, x + h * 0.22 + sw + h * 0.28, cy + 0.5);
  return w;
}

/** Title with an optional chip of text size `chipSize` after it, cut to end before `right`. */
function title(
  ctx: CanvasRenderingContext2D,
  text: string,
  chip: string | null,
  { x, cy, right }: { x: number; cy: number; right: number },
  px: number,
  size = 12.5,
  chipSize = 10.5,
) {
  const chipW = chip ? chipWidth(ctx, chip, chipSize) + 8 : 0;
  ctx.font = font(size, 600);
  ctx.textBaseline = "middle";
  const t = fit(ctx, text, Math.max(20, right - x - chipW));
  ctx.fillStyle = THEME.ink;
  ctx.fillText(t, x, cy);
  if (chip) qualityChip(ctx, chip, x + ctx.measureText(t).width + 8, cy, chipSize, px);
}

/** Up to `max` lines of `text` wrapped to `width`; the last one cut with an ellipsis. */
export function wrapLines(ctx: CanvasRenderingContext2D, text: string, width: number, max: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (let i = 0; i < words.length; i++) {
    const next = line ? `${line} ${words[i]}` : words[i];
    if (ctx.measureText(next).width <= width || !line) {
      line = next;
      continue;
    }
    lines.push(line);
    line = words[i];
    if (lines.length === max - 1) {
      line = words.slice(i).join(" ");
      break;
    }
  }
  if (line) lines.push(line);
  return lines.slice(0, max).map((s, i) => (i === max - 1 ? fit(ctx, s, width) : s));
}

function paragraph(
  ctx: CanvasRenderingContext2D,
  text: string,
  { x, top, width, max }: { x: number; top: number; width: number; max: number },
  color: string,
  size = 12,
  lineH = 16,
) {
  ctx.font = font(size, 500);
  ctx.fillStyle = color;
  ctx.textBaseline = "middle";
  wrapLines(ctx, text, width, max).forEach((s, i) => ctx.fillText(s, x, top + lineH / 2 + i * lineH));
}

/** Text in pieces of their own colour and weight on one line, cut at `right`. */
function runs(ctx: CanvasRenderingContext2D, parts: { text: string; color: string; weight?: number }[], x: number, cy: number, right: number, size: number) {
  ctx.textBaseline = "middle";
  for (const p of parts) {
    ctx.font = font(size, p.weight ?? 500);
    const t = fit(ctx, p.text, right - x);
    if (!t || t === "…") return;
    ctx.fillStyle = p.color;
    ctx.fillText(t, x, cy);
    x += ctx.measureText(t).width;
    if (t !== p.text) return;
  }
}

// ---------- Fuente ----------

const mb = (bytes: number) => `${num(Math.max(1, Math.round(bytes / 1_000_000)))} MB`;

/** The meta line of a source: file and sheet, connection, or the expected columns while it waits. */
export function sourceMeta(l: PrepLook, spec: SourceSpec | null): string {
  if (!spec) return "Definición con errores";
  if (l.state?.status === "waiting_file" && spec.expects) return spec.expects.columns.map((c) => c.name).join(" · ");
  if (spec.origin.type === "query") return `${l.connection?.name ?? "Sin conexión"} · consulta`;
  const sheet = spec.origin.sheet ? `hoja ${spec.origin.sheet}` : null;
  return [fileOf(l) ?? "Archivo por llegar", sheet].filter(Boolean).join(" · ");
}

type SourceBody = { kind: "waiting" | "loading" | "engine" | "download" | "error" | "example" | "rows" | "none"; text: string };

/** The body of a source, by state: what a person reads under the meta line. */
export function sourceBody(l: PrepLook, spec: SourceSpec | null): SourceBody {
  const s = l.state;
  if (s?.status === "waiting_file") return { kind: "waiting", text: "Falta este archivo. Arrástralo aquí." };
  if (s?.status === "running") return { kind: "loading", text: `Leyendo…${seconds(l)}` };
  if (showsEngine(l)) return engineBody(l.engine!);
  if (s?.status === "error") return { kind: "error", text: s.error ? errorText(s.error) : "No se pudo leer." };
  if (s?.rowsOut !== undefined) return rowsBody(l, s, s.rowsOut, spec);
  return { kind: "none", text: "Sin leer todavía" };
}

function engineBody(e: NonNullable<PrepLook["engine"]>): SourceBody {
  if (e.progress != null) return { kind: "download", text: `Descargando… ${num(Math.round(e.progress * 100))} %` };
  return { kind: "engine", text: `Trama descarga una vez su motor de datos (${mb(e.bytes)}).` };
}

function rowsBody(l: PrepLook, s: NodeState, n: number, spec: SourceSpec | null): SourceBody {
  if (s.quality === "example") {
    const verb = n === 1 ? "Reemplázala" : "Reemplázalas";
    return { kind: "example", text: `${plural(n, "fila", "filas")} de ejemplo. ${verb} arrastrando el archivo real.` };
  }
  const cols = s.columns?.length ?? 0;
  const when = whenText(s.at, l.now);
  const verb = spec?.origin.type === "query" ? "leído" : "cargado";
  return { kind: "rows", text: [plural(cols, "columna", "columnas"), when && `${verb} ${when}`].filter(Boolean).join(" · ") };
}

function columnStrip(ctx: CanvasRenderingContext2D, l: PrepLook, columns: NonNullable<NodeState["columns"]>, x: number, y: number) {
  const fits = Math.floor((l.w - 28 + 2) / 8);
  const ink = THEME.ink;
  columns.slice(0, Math.min(STRIP_MAX, fits)).forEach((c, i) => {
    const bx = x + i * 8;
    ctx.fillStyle = withAlpha(ink, 0.06);
    ctx.fillRect(bx, y, 6, 14);
    const fill = 14 * Math.max(0, Math.min(1, c.complete));
    ctx.fillStyle = c.complete < 0.6 ? hatch(ctx) : withAlpha(ink, 0.22);
    ctx.fillRect(bx, y + 14 - fill, 6, fill);
  });
}

/** The open node's header line: title on the left, meta and checks on the right before the dot and the fold button. */
function openHead(ctx: CanvasRenderingContext2D, l: PrepLook, text: string, chip: string | null, parts: { text: string; color: string }[]) {
  let right = l.w - OPEN_RIGHT - 30;
  ctx.font = font(11, 500);
  ctx.textBaseline = "middle";
  for (const p of [...parts].reverse()) {
    if (!p.text) continue;
    const w = ctx.measureText(p.text).width;
    ctx.fillStyle = p.color;
    ctx.fillText(p.text, right - w, 22);
    right -= w + 12;
  }
  title(ctx, text, chip, { x: 44, cy: 22, right }, l.px);
}

function drawSource(ctx: CanvasRenderingContext2D, l: PrepLook) {
  const spec = prepSpecOf(l.node as PrepNode & { kind: "source" });
  const body = sourceBody(l, spec);
  const chip = body.kind === "example" || l.state?.quality === "sample" ? qualityWord(l.state) : null;
  if (l.expanded) return openHead(ctx, l, spec?.title || prepName(l.node), chip, [{ text: sourceMeta(l, spec), color: spec ? THEME.muted : THEME.danger }]);
  title(ctx, spec?.title || prepName(l.node), chip, { x: 44, cy: 22, right: l.w - 30 }, l.px);
  ctx.font = font(11, 500);
  ctx.fillStyle = spec ? THEME.muted : THEME.danger;
  ctx.fillText(fit(ctx, sourceMeta(l, spec), l.w - 58), 44, 40);
  const x = 14, width = l.w - 28;
  switch (body.kind) {
    case "rows": {
      const s = l.state!;
      runs(ctx, [{ text: rowsText(s.rowsOut!), color: THEME.ink, weight: 600 }, { text: ` · ${body.text}`, color: THEME.muted }], x, 65, l.w - 14, 12);
      if (s.columns?.length) columnStrip(ctx, l, s.columns, x, 79);
      break;
    }
    case "download": {
      const p = l.engine!.progress!;
      ctx.fillStyle = THEME.line;
      ctx.fillRect(0, 52, l.w, 2);
      ctx.fillStyle = THEME.accent;
      ctx.fillRect(0, 52, l.w * Math.max(0, Math.min(1, p)), 2);
      ctx.font = font(12, 600);
      ctx.fillStyle = THEME.ink;
      ctx.fillText(body.text, x, 66);
      ctx.font = font(11, 500);
      ctx.fillStyle = THEME.muted;
      ctx.fillText(fit(ctx, `Motor de datos para leer archivos · ${mb(l.engine!.bytes)}`, width), x, 84);
      break;
    }
    case "engine": {
      ctx.font = font(11.5, 500);
      ctx.fillStyle = THEME.muted;
      ctx.fillText(fit(ctx, body.text, width), x, 65);
      const b = DOWNLOAD_BUTTON;
      ctx.beginPath();
      ctx.roundRect(b.x, b.y, b.w, b.h, 7);
      ctx.fillStyle = THEME.accent;
      ctx.fill();
      ctx.font = font(11.5, 600);
      ctx.fillStyle = THEME.onAccent;
      ctx.textAlign = "center";
      ctx.fillText("Descargar", b.x + b.w / 2, b.y + b.h / 2 + 0.5);
      ctx.textAlign = "left";
      break;
    }
    case "example":
    case "error":
      paragraph(ctx, body.text, { x, top: 57, width, max: 2 }, body.kind === "error" ? THEME.danger : THEME.muted);
      break;
    default:
      ctx.font = font(12, 500);
      ctx.fillStyle = THEME.muted;
      ctx.fillText(fit(ctx, body.text, width), x, 65);
  }
}

// ---------- Paso ----------

/** "Unir · 2 entradas", "Programa en Python · 1 entrada". */
export function stepMeta(spec: StepSpec | null, inputs: number): string {
  if (!spec) return "Definición con errores";
  const what = TECHNIQUE[spec.technique] + (spec.language === "python" ? " en Python" : "");
  return `${what} · ${inputs ? plural(inputs, "entrada", "entradas") : "sin entradas"}`;
}

/** "✓ 3" when every check passed, "1 por revisar" when some failed; null before a run or without checks. */
export function checksText(s: NodeState | undefined): { text: string; ok: boolean } | null {
  if (s?.status !== "done" || !s.checks?.length) return null;
  const failing = s.checks.filter((c) => !c.ok).length;
  return failing ? { text: `${num(failing)} por revisar`, ok: false } : { text: `✓ ${num(s.checks.length)}`, ok: true };
}

/** The count line of a step: rows, or what it is doing or waiting for. */
export function stepCount(l: PrepLook): { text: string; color: string; extra?: string } {
  const s = l.state;
  if (s?.status === "running") return { text: `Procesando…${seconds(l)}`, color: THEME.muted };
  if (s?.status === "needs_review") return { text: "Espera tu revisión", color: THEME.accentText };
  if (s?.status === "error") return { text: s.error ? errorText(s.error) : "Falló este paso.", color: THEME.danger };
  if (s?.status === "queued") return { text: "En cola…", color: THEME.muted };
  if (s?.rowsOut !== undefined) {
    const extra = s.duplicates ? `${plural(s.duplicates, "fila repetida", "filas repetidas")}` : undefined;
    return { text: rowsText(s.rowsOut), color: s.status === "done" ? THEME.muted : THEME.faint, extra };
  }
  return { text: "Sin ejecutar", color: THEME.muted };
}

function drawStep(ctx: CanvasRenderingContext2D, l: PrepLook) {
  const spec = prepSpecOf(l.node as PrepNode & { kind: "step" });
  const checks = checksText(l.state);
  if (l.expanded) {
    const parts = [{ text: stepMeta(spec, l.inputs), color: spec ? THEME.muted : THEME.danger }];
    if (checks) parts.push({ text: checks.text, color: checks.ok ? THEME.okText : THEME.accentText });
    return openHead(ctx, l, spec?.title || prepName(l.node), null, parts);
  }
  const edge = l.w;
  title(ctx, spec?.title || prepName(l.node), null, { x: 44, cy: 22, right: edge - 30 }, l.px);
  let metaRight = edge - 14;
  if (checks) {
    ctx.font = font(11, 500);
    const cw = ctx.measureText(checks.text).width;
    ctx.fillStyle = checks.ok ? THEME.okText : THEME.accentText;
    ctx.fillText(checks.text, edge - 14 - cw, 40);
    metaRight -= cw + 8;
  }
  ctx.font = font(11, 500);
  ctx.fillStyle = spec ? THEME.muted : THEME.danger;
  ctx.fillText(fit(ctx, stepMeta(spec, l.inputs), metaRight - 44), 44, 40);
  if (spec?.says) paragraph(ctx, spec.says, { x: 14, top: 56, width: l.w - 28, max: 2 }, THEME.ink);
  const c = stepCount(l);
  const parts = [{ text: c.text, color: c.color }];
  if (c.extra) parts.push({ text: " · ", color: THEME.muted }, { text: c.extra, color: THEME.danger });
  runs(ctx, parts, 14, l.h - 20, l.w - 14, 11);
}

// ---------- Tabla ----------

/** "8.931 filas · 14 columnas · hoy 14:05", or "Sin datos todavía · 14 columnas". */
export function tableMeta(l: PrepLook, spec: TableSpec | null): { text: string; color: string } {
  const s = l.state;
  const cols = s?.columns?.length ?? Object.keys(spec?.columns ?? {}).length;
  const colText = cols ? plural(cols, "columna", "columnas") : null;
  if (s?.status === "running") return { text: `Procesando…${seconds(l)}`, color: THEME.muted };
  if (s?.status === "error") return { text: s.error ? errorText(s.error) : "No se pudo publicar.", color: THEME.danger };
  if (s?.rowsOut !== undefined) return { text: [rowsText(s.rowsOut), colText, whenText(s.at, l.now)].filter(Boolean).join(" · "), color: s.status === "done" ? THEME.muted : THEME.faint };
  return { text: ["Sin datos todavía", colText].filter(Boolean).join(" · "), color: THEME.muted };
}

export const readersText = (n: number) => (n === 1 ? "La usa 1 pizarra" : `La usan ${num(n)} pizarras`);

export const MAX_MINIATURES = 3;

/** The 3-unit hatched rule along the top of a picture whose rows are not the complete data. */
export function qualityRule(ctx: CanvasRenderingContext2D, x: number, y: number, w: number) {
  ctx.fillStyle = hatch(ctx);
  ctx.fillRect(x, y, w, 3);
}

/** A reader board's picture, or a neutral stand-in until it is drawn. */
function miniature(ctx: CanvasRenderingContext2D, r: ReaderLook, b: { x: number; y: number; w: number; h: number }, px: number) {
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(b.x, b.y, b.w, b.h, 6);
  ctx.fillStyle = THEME.canvas;
  ctx.fill();
  ctx.clip();
  if (r.picture) ctx.drawImage(r.picture, b.x, b.y, b.w, b.h);
  else {
    ctx.fillStyle = withAlpha(THEME.ink, 0.08);
    ctx.fillRect(b.x + 6, b.y + 6, 26, 12);
    ctx.fillRect(b.x + 36, b.y + 6, 22, 12);
    ctx.fillRect(b.x + 6, b.y + 22, 52, 12);
  }
  if (r.quality) qualityRule(ctx, b.x, b.y, b.w);
  ctx.restore();
  ctx.beginPath();
  ctx.roundRect(b.x, b.y, b.w, b.h, 6);
  ctx.strokeStyle = THEME.line;
  ctx.lineWidth = Math.max(px, 1);
  ctx.stroke();
}

function drawTable(ctx: CanvasRenderingContext2D, l: PrepLook) {
  const spec = prepSpecOf(l.node as PrepNode & { kind: "table" });
  const meta = tableMeta(l, spec);
  const metaText = spec ? meta.text : "Definición con errores";
  if (l.expanded) return openHead(ctx, l, prepName(l.node), qualityWord(l.state), [{ text: metaText, color: spec ? meta.color : THEME.danger }]);
  title(ctx, prepName(l.node), qualityWord(l.state), { x: 44, cy: 22, right: l.w - 30 }, l.px);
  ctx.font = font(11, 500);
  ctx.fillStyle = spec ? meta.color : THEME.danger;
  ctx.fillText(fit(ctx, metaText, l.w - 58), 44, 40);
  if (spec?.description) paragraph(ctx, spec.description, { x: 14, top: 56, width: l.w - 28, max: 2 }, THEME.ink);
  const readers = l.readers ?? [];
  ctx.font = font(11, 500);
  if (!readers.length) {
    ctx.fillStyle = THEME.faint;
    ctx.fillText(fit(ctx, "Ninguna pizarra la usa todavía.", l.w - 28), 14, l.h - 19);
    return;
  }
  const boxes = miniatureBoxes(l);
  boxes.forEach((b, i) => miniature(ctx, readers[i], b, l.px));
  const last = boxes.at(-1)!;
  const x = last.x + last.w + 10;
  ctx.font = font(11, 500);
  ctx.fillStyle = THEME.muted;
  ctx.textBaseline = "middle";
  const lines = wrapLines(ctx, readersText(readers.length), l.w - 14 - x, 2);
  lines.forEach((t, i) => ctx.fillText(t, x, last.y + last.h / 2 + (i - (lines.length - 1) / 2) * 14));
}

// ---------- levels ----------

function tiny(ctx: CanvasRenderingContext2D, l: PrepLook): boolean {
  ctx.fillStyle = `rgba(${THEME.strokeRgb},0.08)`;
  ctx.fillRect(14, l.h * 0.28, l.w * 0.5, l.h * 0.18);
  ctx.fillRect(14, l.h * 0.6, l.w - 28, l.h * 0.2);
  const r = Math.min(Math.max(5, 5 * l.px), 14);
  return drawDot(ctx, l, l.w - r * 2, r * 2, r);
}

/** The far line: rows, or the state in a few words. */
export function farLine(l: PrepLook): { text: string; accent: boolean } {
  const s = l.state;
  if (l.node.kind === "step") {
    const c = stepCount(l);
    return { text: c.text, accent: c.color === THEME.accentText };
  }
  if (l.node.kind === "table") return { text: s?.rowsOut !== undefined ? rowsText(s.rowsOut) : "Sin datos todavía", accent: false };
  const body = sourceBody(l, prepSpecOf(l.node as PrepNode & { kind: "source" }));
  if (body.kind === "waiting") return { text: "Falta el archivo", accent: true };
  if (body.kind === "download" || body.kind === "loading" || body.kind === "none") return { text: body.text, accent: false };
  if (body.kind === "engine") return { text: "Falta el motor de datos", accent: true };
  if (body.kind === "error") return { text: "No se pudo leer", accent: false };
  if (body.kind === "example") return { text: `${num(s!.rowsOut!)} filas de ejemplo`, accent: false };
  return { text: rowsText(s!.rowsOut!), accent: false };
}

const titleOf = (n: PrepNode) => (n.kind === "table" ? prepName(n) : (prepSpecOf(n)?.title || prepName(n)));

/** Glyph, title and one line at a size that reads when the board is zoomed out. */
function far(ctx: CanvasRenderingContext2D, l: PrepLook): boolean {
  glyph(ctx, l, 14, 14, 30);
  const chip = l.node.kind === "step" ? null : qualityWord(l.state);
  title(ctx, titleOf(l.node), chip, { x: 54, cy: 29, right: l.w - (dotOf(l) ? 40 : 16) }, l.px, 21, 15);
  const line = farLine(l);
  ctx.font = font(18, 500);
  ctx.fillStyle = line.accent ? THEME.accentText : THEME.muted;
  ctx.fillText(fit(ctx, line.text, l.w - 28), 14, 70);
  return drawDot(ctx, l, l.w - 23, 29, 7);
}

function sheetText(l: PrepLook, spec: ReturnType<typeof prepSpecOf>) {
  if (spec && "says" in spec) return spec.says;
  if (spec && "description" in spec) return spec.description;
  return sourceMeta(l, spec as SourceSpec | null);
}

/** What an open node shows below its header while the sheet is too small to use: its sentence. */
function farSheet(ctx: CanvasRenderingContext2D, l: PrepLook, top: number) {
  const spec = prepSpecOf(l.node);
  const text = sheetText(l, spec);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, top, l.w, l.h - top);
  ctx.clip();
  ctx.fillStyle = `rgba(${THEME.strokeRgb},0.04)`;
  ctx.fillRect(10, top, l.w - 20, l.h - top - 10);
  paragraph(ctx, text || "Sin descripción", { x: 24, top: top + 14, width: l.w - 48, max: Math.max(1, Math.floor((l.h - top - 40) / 26)) }, THEME.muted, 18, 26);
  ctx.restore();
}

/**
 * Draws a prep node's content over its card at the level its zoom gives: near, everything; far, glyph,
 * title and one line; tiny, blocks and the state dot. Returns true while it animates.
 */
export function drawPrepNode(ctx: CanvasRenderingContext2D, l: PrepLook): boolean {
  const level = prepLevel(l.k);
  if (level === "tiny") return tiny(ctx, l);
  if (level === "far") {
    const busy = far(ctx, l);
    if (l.expanded) farSheet(ctx, l, 96);
    return busy;
  }
  glyph(ctx, l, 14, 12, 20);
  if (l.node.kind === "source") drawSource(ctx, l);
  else if (l.node.kind === "step") drawStep(ctx, l);
  else drawTable(ctx, l);
  const busy = drawDot(ctx, l, l.w - 18 - (l.expanded ? OPEN_RIGHT : 0), 22, 4);
  return busy;
}

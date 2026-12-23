import { failureLines, isTimeout, runText, shownStatus, STATUS_LABEL, type LiveStatus, type QueryState } from "../live/client";
import { ago, type Reading } from "../live/data";
import { readAtText } from "../sharing/snapshot";
import { THEME } from "../theme";
import { ORGANIZATION_SCOPED, type BoardDoc, type BoardNode, type LiveNode, type LiveView } from "./document";
import { paletteOf, withAlpha, withPalette, type Palette } from "./kinds/color";
import { hatch } from "./hatch";
import { implOf, kindFailed, kindOf, parseSpec, type AnyInfo, type AnyKind } from "./kinds";
import { farTitleH, font, message, twoLines } from "./kinds/draw";
import type { Frame, Lod, Underlay } from "./kinds/types";
import type { LayerFeed } from "./kinds/geo/layer";
import { clamp, easeOutCubic } from "./motion";

export const HEADER_H = 32;
/** Zoom at which 12-unit text is 9 px on screen; below it a near view lays out as if seen at this zoom. */
export const TEXT_K = 0.75;
/** On-screen size in CSS px a near layout needs; a node smaller than this at TEXT_K needs its size at TEXT_K. */
const NEAR_PX = { w: 260, h: 180 };
/** Shorter on-screen side under which a view draws as blocks. */
const TILE_PX = 90;
/** Thresholds move by this fraction away from the current level, so a node at one does not flicker. */
const BAND = 0.06;
const PULSE_S = 0.9;

/** The drawing state of one live node, rebuilt when its view changes and updated when its rows do. */
export interface LiveEntry {
  view: LiveView;
  info?: AnyInfo;
  /** The kind's drawing code; absent while it loads. */
  kind?: AnyKind;
  loading?: boolean;
  spec?: Record<string, unknown>;
  problem?: string;
  reading?: Reading;
  model: unknown;
  /** Seconds when the rows last changed. */
  changedAt: number;
  /** Level drawn last, for hysteresis. */
  level?: Level;
  /** The palette the model was built with. */
  palette?: Palette;
  /** The layer feeds the model last took, and the model they went to. */
  layers?: { feeds: LayerFeed[]; model: unknown };
}

const sameFeeds = (a: LayerFeed[], b: LayerFeed[]) =>
  a.length === b.length && a.every((f, i) => f.source === b[i].source && f.reading === b[i].reading && f.visible === b[i].visible && f.name === b[i].name);

/** The previous model, when the view kept its kind and the kind can carry it to the new spec. */
function carried(prev: LiveEntry, kindId: string, spec: Record<string, unknown>): unknown {
  if (prev.view.kind !== kindId || !prev.kind?.carry || !prev.spec || prev.model === null || prev.model === undefined) return null;
  return prev.kind.carry(prev.model, prev.spec, spec);
}

function freshEntry(prev: LiveEntry | undefined, n: LiveNode): LiveEntry {
  const info = kindOf(n.view.kind);
  const kind = implOf(n.view.kind);
  const loading = !!info && !kind && !kindFailed(n.view.kind);
  const parsed = parseSpec(n.view.kind, n.view.spec);
  const kept = prev && kind && "spec" in parsed ? carried(prev, n.view.kind, parsed.spec) : null;
  return { view: n.view, info, kind, loading, model: kept, changedAt: kept ? prev!.changedAt : -Infinity, ...("spec" in parsed ? { spec: parsed.spec } : { problem: parsed.problem }) };
}

/** `feeds`: a map's inputs after the first, which it draws as layers. */
export function syncEntry(prev: LiveEntry | undefined, n: LiveNode, reading: Reading | undefined, t: number, feeds?: LayerFeed[], palette: Palette = paletteOf()): LiveEntry {
  let e = prev;
  if (e?.view !== n.view || (e.loading && implOf(n.view.kind))) {
    e = freshEntry(prev, n);
    if (e.model && prev?.reading && !reading) reading = prev.reading;
  }
  const recolor = !!e.palette && e.palette !== palette;
  e.palette = palette;
  const { kind, spec } = e;
  const rows = reading ?? e.reading;
  if (rows && (e.reading !== rows || recolor) && kind && spec) {
    e.model = withPalette(palette, () => kind.update(e.model, rows, spec, t));
    if (e.reading && e.reading !== rows) e.changedAt = t;
    e.reading = rows;
  }
  if (feeds && kind?.layers && spec && e.model && (e.layers?.model !== e.model || !sameFeeds(e.layers.feeds, feeds))) {
    withPalette(palette, () => kind.layers!(e.model, spec, feeds));
    e.layers = { feeds, model: e.model };
  }
  return e;
}

/** The palette of a view: its own, else the board's, else the project's. */
export const viewPalette = (doc: BoardDoc, n: BoardNode): Palette => paletteOf(n.spec.palette as string | undefined, doc.palette);

const SEVERITY: Record<LiveStatus, number> = { vivo: 0, cargando: 1, sin_definir: 1, al_preparar: 1, sin_conexion: 2, atrasado: 3, falta_conexion: 4, falta_credencial: 4, error: 4 };

/** The worse of two states, for a node whose dot speaks for several inputs. */
export const worstStatus = (a: LiveStatus, b: LiveStatus): LiveStatus => (SEVERITY[b] > SEVERITY[a] ? b : a);

function stateTail(status: LiveStatus, state: QueryState | undefined): string {
  const run = runText(state);
  if (status === "vivo") return run ? ` ${run}` : "";
  const when = state?.readingAt ? ", lectura " + ago(Date.parse(state.readingAt)) : "";
  const tail = run ? ` ${run}` : "";
  return ` Estado: ${STATUS_LABEL[status].toLowerCase()}${when}.${tail}`;
}

/** Text for the agent and assistive tech: the kind's summary plus the state when it is not live. */
export function describeLive(n: LiveNode, state: QueryState | undefined, entry?: LiveEntry, unbound = false): string {
  const e = entry ?? syncEntry(undefined, n, state?.reading, 0);
  const name = e.info?.label ?? "Vista";
  if (unbound) return `${name}: sin consulta; conéctala a un nodo de consulta.`;
  if (!e.info || !e.spec) return `${name} sin columnas elegidas: ${e.problem ?? n.view.kind}.`;
  const tail = stateTail(shownStatus(state), state);
  const title = `${name} «${e.info.title(e.spec)}»`;
  if (!e.kind) return `${title}: ${e.loading ? "cargando la vista" : "la vista no se pudo cargar"}.${tail}`;
  if (!e.reading) return `${title}: sin lectura todavía.${tail}`;
  return e.kind.summary(e.model, e.spec) + tail;
}

function colorOf(s: LiveStatus): string {
  if (s === "vivo") return THEME.ok;
  if (s === "atrasado") return THEME.accent;
  if (s === "error" || s === "falta_credencial" || s === "falta_conexion") return THEME.danger;
  return THEME.faint;
}

const COUNT = new Intl.NumberFormat("es");

/** "Datos del 5 dic, 14:32", and how many rows a cut reading keeps. */
export function snapshotText(r: Reading): string {
  const when = readAtText(r.at);
  return r.truncated ? `${when} · primeras ${COUNT.format(r.rows.length)} filas` : when;
}

/** What a view without rows says, and a second, smaller line. */
export function waitingLines(status: LiveStatus, state: QueryState | undefined, now = Date.now()): [string, string?] {
  if (state?.origin === "snapshot") return ["Sin datos todavía"];
  const run = runText(state, now);
  if (status === "cargando") return [run ?? "Cargando…"];
  if (status === "falta_credencial" && state?.key.startsWith(`["${ORGANIZATION_SCOPED}"`)) return ["Inicia sesión en ModularIoT para ver estos datos", "Cuenta › Iniciar sesión"];
  if (status === "falta_credencial") return ["Falta la credencial de la conexión"];
  if (status === "falta_conexion") return ["Falta la conexión en este equipo"];
  if (status === "sin_definir") return ["La consulta está sin definir"];
  if (status === "al_preparar") return ["Se lee al preparar los datos", "Las tablas que publica la preparación tienen sus filas"];
  const lines: [string, string?] = state?.error ? failureLines(state.error, state.timeoutSeconds) : [STATUS_LABEL[status]];
  return run ? [lines[0], run] : lines;
}

export interface LiveDraw {
  w: number;
  h: number;
  px: number;
  k: number;
  level: Level;
  t: number;
  dt: number;
  reduced: boolean;
  hover: { x: number; y: number } | null;
  /** No query node feeds the view. */
  unbound?: boolean;
  /** The dot's state when other inputs are worse than the view's own: a map's layers. */
  dot?: LiveStatus;
  edit?: boolean;
  underlay?: Underlay;
}

/** "near": full layout with header; "far": title and summary; "tile": blocks and the state dot. */
export type Level = "tile" | "far" | "near";

/** Level of a `w` x `h` node at zoom `k`, from its size on screen; `prev` adds hysteresis. */
export function levelOf(w: number, h: number, k: number, prev?: Level): Level {
  const sw = w * k;
  const sh = h * k;
  const band = (held: boolean) => {
    if (prev === undefined) return 1;
    return held ? 1 - BAND : 1 + BAND;
  };
  const m = band(prev === "near");
  if (sw >= Math.min(NEAR_PX.w, w * TEXT_K) * m && sh >= Math.min(NEAR_PX.h, h * TEXT_K) * m) return "near";
  return Math.min(sw, sh) >= TILE_PX * band(prev !== "tile") ? "far" : "tile";
}

/** World units per layout unit: above 1 when a near view lays out larger so its text stays legible. */
export function layoutScale(level: Level, k: number): number {
  return level === "near" && k < TEXT_K ? TEXT_K / k : 1;
}

/** Where tiles go under a map node at `level`, in world units: the body in near view, below the title in far view. */
export function tileBox(level: Level, w: number, h: number, k: number): Box {
  if (level !== "near") {
    const top = farTitleH(h);
    return { x: 0, y: top, w, h: h - top };
  }
  const head = HEADER_H * layoutScale(level, k);
  return { x: 0, y: head, w, h: h - head };
}

type Box = { x: number; y: number; w: number; h: number };

/** The frame a kind draws into, in layout units; `g` is layoutScale. */
export function frameOf(o: LiveDraw, g = layoutScale(o.level, o.k)): Frame {
  const lod: Lod = o.level === "near" ? "near" : "far";
  const w = o.w / g;
  const h = o.h / g;
  const body = lod === "near" ? { x: 0, y: HEADER_H, w, h: h - HEADER_H } : { x: 0, y: 0, w, h };
  const hover = lod === "near" && o.hover ? { x: o.hover.x / g, y: o.hover.y / g } : null;
  return { w, h, body, px: o.px / g, lod, t: o.t, dt: o.dt, reduced: o.reduced, hover, edit: o.edit, underlay: o.level === "tile" ? undefined : scaled(o.underlay, g) };
}

function scaled(u: Underlay | undefined, g: number): Underlay | undefined {
  if (u?.kind !== "tiles" || g === 1) return u;
  const b = u.box;
  return {
    ...u,
    box: { x: b.x / g, y: b.y / g, w: b.w / g, h: b.h / g },
    project: (ll) => {
      const [x, y] = u.project(ll);
      return [x / g, y / g];
    },
  };
}

function dot(ctx: CanvasRenderingContext2D, status: LiveStatus, x: number, y: number, r: number, o: LiveDraw, changedAt: number): boolean {
  const color = colorOf(status);
  const loading = !o.reduced && status === "cargando";
  ctx.save();
  if (loading) ctx.globalAlpha *= 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(o.t * 5));
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  if (status === "sin_conexion" || status === "falta_credencial") {
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(o.px * 1.5, r * 0.35);
    ctx.stroke();
  } else {
    ctx.fillStyle = color;
    ctx.fill();
  }
  ctx.restore();
  const p = (o.t - changedAt) / PULSE_S;
  const pulsing = !o.reduced && p >= 0 && p < 1;
  if (pulsing) {
    ctx.save();
    ctx.globalAlpha *= (1 - p) * 0.5;
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(o.px, r * 0.25);
    ctx.beginPath();
    ctx.arc(x, y, r * (1 + 2.2 * easeOutCubic(p)), 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }
  return loading || pulsing;
}

function dashedBorder(ctx: CanvasRenderingContext2D, o: LiveDraw) {
  ctx.save();
  ctx.setLineDash([4 * o.px, 4 * o.px]);
  ctx.strokeStyle = `rgba(${THEME.strokeRgb},0.35)`;
  ctx.lineWidth = o.px;
  ctx.beginPath();
  ctx.roundRect(0, 0, o.w, o.h, 12);
  ctx.stroke();
  ctx.restore();
}

/** Blocks and the state dot only, when text would be too small to read. */
function drawTiny(ctx: CanvasRenderingContext2D, status: LiveStatus, o: LiveDraw, changedAt: number): boolean {
  ctx.fillStyle = `rgba(${THEME.strokeRgb},0.08)`;
  ctx.fillRect(14, o.h * 0.3, o.w * 0.5, o.h * 0.18);
  ctx.fillRect(14, o.h * 0.62, o.w - 28, o.h * 0.2);
  const r = Math.min(Math.max(5, 5 * o.px), Math.min(o.w, o.h) * 0.14);
  return dot(ctx, status, o.w - r * 1.8, r * 1.8, r, o, changedAt);
}

/** The header label; null when live and nothing is running long. Rows a desktop sent to a shared board say when they were read. */
function statusText(status: LiveStatus, state: QueryState | undefined): string | null {
  if (state?.origin === "snapshot" && state.reading) return snapshotText(state.reading);
  const run = runText(state);
  if (status === "vivo") return run;
  if (status === "cargando") return run ?? STATUS_LABEL[status];
  const label = status === "atrasado" && isTimeout(state?.error) ? "Tiempo agotado" : STATUS_LABEL[status];
  const base = status === "atrasado" && state?.readingAt ? `${label} · ${ago(Date.parse(state.readingAt))}` : label;
  return run ? `${base} · ${run}` : base;
}

/** "Ejemplo" or "Muestra" when the rows are not the complete data. */
export function qualityMark(state: QueryState | undefined): string | null {
  const q = state?.reading?.quality;
  if (q === "example") return "Ejemplo";
  return q === "sample" ? "Muestra" : null;
}

const MARK_RULE = 3;

/** Title, state label and dot in near view. */
function drawHeader(ctx: CanvasRenderingContext2D, e: LiveEntry, status: LiveStatus, state: QueryState | undefined, o: LiveDraw): boolean {
  const title = e.info && e.spec ? e.info.title(e.spec) : (e.info?.label ?? "Vista");
  let right = o.w - 26;
  ctx.textBaseline = "middle";
  const mark = status === "error" || status === "falta_credencial" ? null : qualityMark(state);
  const label = mark ?? statusText(status, state);
  if (mark) {
    ctx.font = font(10.5, 500);
    const lw = ctx.measureText(mark).width;
    ctx.fillStyle = THEME.accentText;
    ctx.fillText(mark, right - lw, HEADER_H / 2 + 1);
    const sx = right - lw - 16;
    ctx.beginPath();
    ctx.roundRect(sx, HEADER_H / 2 - 4, 10, 10, 2);
    ctx.fillStyle = hatch(ctx);
    ctx.fill();
    ctx.strokeStyle = withAlpha(THEME.accent, 0.5);
    ctx.lineWidth = Math.max(o.px, 0.75);
    ctx.stroke();
    right = sx - 10;
  } else if (label) {
    ctx.font = font(10.5, 500);
    const lw = ctx.measureText(label).width;
    ctx.fillStyle = status === "error" || status === "falta_credencial" ? THEME.danger : THEME.muted;
    ctx.fillText(label, right - lw, HEADER_H / 2 + 1);
    right -= lw + 10;
  }
  ctx.font = font(12, 600);
  ctx.fillStyle = THEME.ink;
  if (ctx.measureText(title).width <= right - 14) ctx.fillText(title, 14, HEADER_H / 2 + 1);
  else {
    ctx.font = font(10.5, 600);
    const lines = twoLines(ctx, title, right - 14);
    lines.forEach((line, i) => ctx.fillText(line, 14, HEADER_H / 2 + 1 + (i - (lines.length - 1) / 2) * 12.5));
  }
  return dot(ctx, o.dot ?? status, o.w - 16, HEADER_H / 2 + 1, 4, o, e.changedAt);
}

/** Draws a live node's content over its card; returns true while it animates. */
export function drawLive(ctx: CanvasRenderingContext2D, e: LiveEntry, state: QueryState | undefined, o: LiveDraw): boolean {
  const status = shownStatus(state);
  if (status === "sin_conexion" || o.unbound) dashedBorder(ctx, o);
  if (o.level === "tile") return drawTiny(ctx, o.dot ?? status, o, e.changedAt);
  const g = layoutScale(o.level, o.k);
  if (g === 1) return drawScaled(ctx, e, status, state, o, frameOf(o, g));
  ctx.save();
  ctx.scale(g, g);
  try {
    return drawScaled(ctx, e, status, state, { ...o, w: o.w / g, h: o.h / g, px: o.px / g }, frameOf(o, g));
  } finally {
    ctx.restore();
  }
}

function drawScaled(ctx: CanvasRenderingContext2D, e: LiveEntry, status: LiveStatus, state: QueryState | undefined, o: LiveDraw, f: Frame): boolean {
  if (o.unbound) {
    message(ctx, "Sin consulta: conecta un nodo de consulta", 0, 0, o.w, o.h, f.lod === "far" ? clamp(o.h * 0.08, 12, 32) : 12);
    return false;
  }

  let busy: boolean;
  if (f.lod === "near") busy = drawHeader(ctx, e, status, state, o);
  else {
    const r = clamp(5 * o.px, 4, Math.min(o.w, o.h) * 0.08);
    busy = dot(ctx, o.dot ?? status, o.w - r * 2.4, r * 2.4, r, o, e.changedAt);
  }

  const drawn = drawBody(ctx, e, status, state, o, f);
  if (e.reading && qualityMark(state)) {
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(0, 0, o.w, o.h, 12);
    ctx.clip();
    ctx.fillStyle = hatch(ctx);
    ctx.fillRect(0, 0, o.w, MARK_RULE);
    ctx.restore();
  }
  return drawn || busy;
}

/** The view itself, or why it cannot show yet; returns true while it animates. */
function drawBody(ctx: CanvasRenderingContext2D, e: LiveEntry, status: LiveStatus, state: QueryState | undefined, o: LiveDraw, f: Frame): boolean {
  if (e.loading && e.spec) return placeholder(ctx, o, f);
  if (!e.kind || !e.spec) {
    message(ctx, unknownText(e, state), f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  if (!e.reading) {
    drawWaiting(ctx, status, state, o, f);
    return false;
  }
  const dim = status === "atrasado" || status === "sin_conexion" || status === "error";
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(0, 0, o.w, o.h, 12);
  ctx.clip();
  if (f.underlay?.kind === "tiles") (f.underlay.image ? paintTiles : punch)(ctx, f);
  if (dim) ctx.globalAlpha *= 0.55;
  const { kind, spec } = e;
  const busy = withPalette(e.palette ?? paletteOf(), () => kind.draw(ctx, e.model, spec, f));
  ctx.restore();
  return busy;
}

function unknownText(e: LiveEntry, state: QueryState | undefined): string {
  if (!e.info) return "Vista desconocida";
  if (e.spec) return "La vista no se pudo cargar";
  return state?.reading ? "Elige las columnas en el menú del nodo" : "Ejecuta la consulta para elegir columnas";
}

function drawWaiting(ctx: CanvasRenderingContext2D, status: LiveStatus, state: QueryState | undefined, o: LiveDraw, f: Frame) {
  const size = f.lod === "far" ? clamp(o.h * 0.1, 12, 36) : 12;
  const [main, sub] = waitingLines(status, state);
  const { x, y, w, h } = f.body;
  if (!sub) {
    message(ctx, main, x, y, w, h, size);
    return;
  }
  message(ctx, main, x, y - size * 0.75, w, h, size);
  message(ctx, sub, x, y + size * 0.75, w, h, size * 0.9);
}

/** Clears the body to transparent so the tiled map under the canvas shows through. */
function punch(ctx: CanvasRenderingContext2D, f: Frame) {
  if (f.underlay?.kind !== "tiles") return;
  const { x, y, w, h } = f.underlay.box;
  ctx.save();
  ctx.globalCompositeOperation = "destination-out";
  ctx.fillStyle = "#000";
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, [0, 0, 12, 12]);
  ctx.fill();
  ctx.restore();
}

/** Tiles an export drew, with the attribution Mapbox asks for on its maps. */
function paintTiles(ctx: CanvasRenderingContext2D, f: Frame) {
  if (f.underlay?.kind !== "tiles" || !f.underlay.image) return;
  const { x, y, w, h } = f.underlay.box;
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, [0, 0, 12, 12]);
  ctx.clip();
  ctx.drawImage(f.underlay.image, x, y, w, h);
  const text = "© Mapbox © OpenStreetMap";
  ctx.font = font(9, 500);
  const tw = ctx.measureText(text).width;
  ctx.fillStyle = "rgba(255,255,255,0.75)";
  ctx.fillRect(x + w - tw - 14, y + h - 16, tw + 14, 16);
  ctx.fillStyle = "rgba(0,0,0,0.75)";
  ctx.textBaseline = "middle";
  ctx.fillText(text, x + w - tw - 7, y + h - 8);
  ctx.restore();
}

/** Faint bars while a kind's drawing code loads; it fades in once it arrives. */
function placeholder(ctx: CanvasRenderingContext2D, o: LiveDraw, f: Frame): boolean {
  const { x, y, w, h } = f.body;
  const pad = Math.max(12, h * 0.08);
  ctx.fillStyle = `rgba(${THEME.strokeRgb},${o.reduced ? 0.06 : 0.04 + 0.03 * (0.5 + 0.5 * Math.sin(o.t * 3))})`;
  for (let i = 0; i < 3; i++) ctx.fillRect(x + pad, y + pad + i * (h - pad * 2) / 3, (w - pad * 2) * (0.8 - i * 0.2), Math.max(4 * o.px, (h - pad * 2) / 6));
  return !o.reduced;
}

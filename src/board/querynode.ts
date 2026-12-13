import { LOGOS } from "../connections/logos";
import type { TypeId } from "../connections/registry";
import { runText, STATUS_LABEL, type LiveStatus, type QueryState } from "../live/client";
import { ago } from "../live/data";
import { THEME } from "../theme";
import { PILL, queryText, type BoardQuery } from "./document";
import { fit, font } from "./kinds/draw";
import { queryTitle } from "./query";

/** At or above this zoom an open query node shows its editor. */
export const READABLE_K = 0.6;
export const HEAD_H = PILL.h;

const images = new Map<string, HTMLImageElement>();
const waiting = new Set<() => void>();

/** Calls `fn` once when a logo that was loading is ready to draw. */
export function onLogoLoad(fn: () => void): () => void {
  waiting.add(fn);
  return () => waiting.delete(fn);
}

/** The logo of a connection type, once it has loaded; `onLogoLoad` tells when. */
export function connectionLogo(type: string): HTMLImageElement | null {
  const l = LOGOS[type as TypeId];
  if (!l) return null;
  const night = document.documentElement.dataset.theme === "night";
  const key = `${type}:${night ? "n" : "d"}`;
  let img = images.get(key);
  if (!img) {
    img = new Image();
    img.onload = () => waiting.forEach((fn) => fn());
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(night ? l.night : l.day)}`;
    images.set(key, img);
  }
  return img.complete && img.naturalWidth > 0 ? img : null;
}

export interface QueryLook {
  w: number;
  h: number;
  px: number;
  k: number;
  t: number;
  reduced: boolean;
  expanded: boolean;
  query: BoardQuery | undefined;
  /** The connection on this computer; null when it does not exist here, undefined while unknown. */
  connection: { name: string; type: string } | null | undefined;
  status: LiveStatus;
  state: QueryState | undefined;
  now: number;
  /** The editor holds text that has not run: age and rows belong to the last run. */
  stale?: boolean;
}

function dotColor(s: LiveStatus): string {
  if (s === "vivo") return THEME.ok;
  if (s === "atrasado") return THEME.accent;
  if (s === "error" || s === "falta_credencial" || s === "falta_conexion") return THEME.danger;
  return THEME.faint;
}

function metaColor(d: QueryLook): string {
  if (d.status === "falta_conexion" || d.status === "error") return THEME.danger;
  return d.stale ? THEME.faint : THEME.muted;
}

/** The second line of the pill: connection, age and rows, or why it does not run. */
export function metaLine(d: Pick<QueryLook, "connection" | "status" | "state" | "now" | "query" | "stale"> & { expanded?: boolean }): string {
  if (d.status === "falta_conexion") return d.expanded ? "Falta la conexión en este equipo" : "Falta conexión";
  if (d.status === "sin_definir") return "Consulta sin definir";
  const parts: string[] = [];
  if (d.connection) parts.push(d.connection.name);
  if (d.query?.paused) parts.push("en pausa");
  const running = runText(d.state, d.now);
  if (d.status !== "vivo" && !d.query?.paused && !(d.status === "cargando" && running)) parts.push(STATUS_LABEL[d.status].toLowerCase());
  if (running) parts.push(running.toLowerCase());
  return [...parts, ...lastRun(d)].join(" · ");
}

function lastRun(d: Pick<QueryLook, "state" | "now" | "stale">): string[] {
  const run: string[] = [];
  if (d.state?.readingAt) run.push(ago(Date.parse(d.state.readingAt), d.now));
  const n = d.state?.reading?.rowCount;
  if (n !== undefined) run.push(`${n.toLocaleString("es")} ${n === 1 ? "fila" : "filas"}`);
  if (d.stale && run.length) run[0] = `última ejecución ${run[0]}`;
  return run;
}

function dot(ctx: CanvasRenderingContext2D, d: QueryLook, x: number, y: number, r: number): boolean {
  const loading = !d.reduced && d.status === "cargando" && !d.query?.paused;
  ctx.save();
  if (loading) ctx.globalAlpha *= 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(d.t * 5));
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  const ring = d.status === "sin_conexion" || d.status === "falta_credencial" || d.status === "falta_conexion" || d.query?.paused;
  if (ring) {
    ctx.strokeStyle = dotColor(d.status);
    ctx.lineWidth = Math.max(d.px * 1.5, r * 0.4);
    ctx.stroke();
  } else {
    ctx.fillStyle = dotColor(d.status);
    ctx.fill();
  }
  ctx.restore();
  return loading;
}

function mark(ctx: CanvasRenderingContext2D, d: QueryLook, x: number, y: number, size: number) {
  const img = d.connection ? connectionLogo(d.connection.type) : null;
  if (img) {
    const s = size * (LOGOS[d.connection!.type as TypeId]?.scale ?? 1);
    ctx.drawImage(img, x + (size - s) / 2, y + (size - s) / 2, s, s);
    return;
  }
  ctx.save();
  ctx.strokeStyle = d.connection === null ? THEME.danger : THEME.faint;
  ctx.lineWidth = Math.max(d.px, 1.2);
  ctx.setLineDash(d.connection === null ? [2.5, 2.5] : []);
  ctx.beginPath();
  ctx.roundRect(x + 1, y + 1, size - 2, size - 2, 5);
  ctx.stroke();
  ctx.restore();
}

function tiny(ctx: CanvasRenderingContext2D, d: QueryLook): boolean {
  ctx.fillStyle = `rgba(${THEME.strokeRgb},0.08)`;
  ctx.fillRect(14, 16, d.w * 0.45, 12);
  if (d.expanded) ctx.fillRect(14, HEAD_H + 10, d.w - 28, d.h - HEAD_H - 24);
  const r = Math.min(Math.max(5, 5 * d.px), 14);
  return dot(ctx, d, d.w - r * 2, r * 2, r);
}

/** First lines of the text, faint, where the editor is when it is too small to use. */
function farBody(ctx: CanvasRenderingContext2D, d: QueryLook) {
  const text = d.query ? queryText(d.query).trim() : "";
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, HEAD_H, d.w, d.h - HEAD_H);
  ctx.clip();
  ctx.fillStyle = `rgba(${THEME.strokeRgb},0.04)`;
  ctx.fillRect(10, HEAD_H, d.w - 20, d.h - HEAD_H - 10);
  ctx.font = `500 12px ui-monospace, SFMono-Regular, Menlo, monospace`;
  ctx.fillStyle = THEME.muted;
  ctx.textBaseline = "top";
  const lines = (text || "Sin texto").split("\n");
  const max = Math.floor((d.h - HEAD_H - 24) / 17);
  lines.slice(0, max).forEach((line, i) => ctx.fillText(fit(ctx, line, d.w - 40), 20, HEAD_H + 10 + i * 17));
  ctx.restore();
}

/**
 * Draws a query node's card content: connection mark, title, state dot and
 * the meta line; an open node at far zoom also shows the start of its text.
 * Returns true while it animates.
 */
export function drawQueryNode(ctx: CanvasRenderingContext2D, d: QueryLook): boolean {
  if (d.k * 12 < 4) return tiny(ctx, d);
  const near = d.k >= READABLE_K;
  ctx.textBaseline = "middle";
  mark(ctx, d, 14, 12, 20);
  const right = d.expanded && near ? d.w - 76 : d.w - 30;
  ctx.font = font(12.5, 600);
  ctx.fillStyle = d.query && !d.query.legacy && (queryText(d.query).trim() || d.query.title?.trim()) ? THEME.ink : THEME.muted;
  ctx.fillText(fit(ctx, queryTitle(d.query), right - 44), 44, 22);
  ctx.font = font(11, 500);
  ctx.fillStyle = metaColor(d);
  ctx.fillText(fit(ctx, metaLine(d), d.w - 58), 44, 40);
  const busy = dot(ctx, d, d.w - (d.expanded && near ? 56 : 18), 22, 4);
  if (d.expanded) {
    ctx.fillStyle = `rgba(${THEME.strokeRgb},0.08)`;
    ctx.fillRect(0, HEAD_H - 0.5, d.w, Math.max(d.px, 0.5));
    if (!near) farBody(ctx, d);
  }
  return busy;
}

import { STATUS_LABEL, type LiveStatus } from "../live/client";
import type { Reading } from "../live/data";
import { THEME } from "../theme";
import { conditionText, countText, isActive, type FilterSpec } from "./filter";
import { fit, font } from "./kinds/draw";
import { READABLE_K } from "./querynode";

export const FILTER_HEAD_H = 56;
export const FUNNEL_ICON = "M2.5 3.5h11l-4.2 5v4.2l-2.6 1.3V8.5z";

export interface FilterLook {
  w: number;
  h: number;
  px: number;
  k: number;
  spec: FilterSpec;
  /** Rows coming in and rows let through; undefined without a reading. */
  input?: Reading;
  output?: Reading;
  /** The query's own reading, for its count when it sent fewer rows than it has. */
  root?: Reading;
  status: LiveStatus;
  unbound: boolean;
  /** Draw the chips on the canvas, where the node's controls are not shown. */
  chips: boolean;
}

function colorOf(s: LiveStatus): string {
  if (s === "vivo") return THEME.ok;
  if (s === "atrasado") return THEME.accent;
  if (s === "error" || s === "falta_credencial" || s === "falta_conexion") return THEME.danger;
  return THEME.faint;
}

/** The second line: how many rows pass, or why there are none to filter. */
export function filterMeta(d: Pick<FilterLook, "input" | "output" | "root" | "status" | "unbound">): string {
  if (d.unbound) return "Sin entrada: conecta una consulta";
  if (!d.input || !d.output || !d.root) return d.status === "vivo" ? "Sin lectura todavía" : STATUS_LABEL[d.status];
  const count = countText(d.output.rows.length, d.input.rows.length, d.root);
  return d.status === "vivo" || d.status === "cargando" ? count : `${STATUS_LABEL[d.status]} · ${count}`;
}

function funnel(ctx: CanvasRenderingContext2D, x: number, y: number, size: number, px: number) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(size / 16, size / 16);
  ctx.strokeStyle = THEME.muted;
  ctx.lineWidth = Math.max(1.4, (px * 16) / size);
  ctx.lineJoin = "round";
  ctx.stroke(new Path2D(FUNNEL_ICON));
  ctx.restore();
}

function chipRow(ctx: CanvasRenderingContext2D, d: FilterLook) {
  const texts = d.spec.conditions.filter(isActive).map((c) => conditionText(c));
  if (d.spec.text.trim()) texts.unshift(`«${d.spec.text.trim()}»`);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, FILTER_HEAD_H, d.w, d.h - FILTER_HEAD_H);
  ctx.clip();
  ctx.font = font(11.5, 500);
  ctx.textBaseline = "middle";
  const y = FILTER_HEAD_H + Math.min(20, (d.h - FILTER_HEAD_H) / 2);
  if (!texts.length) {
    ctx.fillStyle = THEME.faint;
    ctx.fillText("Sin condiciones", 14, y);
    ctx.restore();
    return;
  }
  let x = 12;
  for (const t of texts) {
    const label = fit(ctx, t, d.w - x - 24);
    const w = ctx.measureText(label).width + 20;
    if (x + w > d.w - 8) break;
    ctx.fillStyle = `rgba(${THEME.strokeRgb},0.06)`;
    ctx.beginPath();
    ctx.roundRect(x, y - 12, w, 24, 12);
    ctx.fill();
    ctx.fillStyle = THEME.ink;
    ctx.fillText(label, x + 10, y + 0.5);
    x += w + 6;
  }
  ctx.restore();
}

/** A filter node's card content: funnel, title, rows passing and its chips. Returns false; it never animates. */
export function drawFilterNode(ctx: CanvasRenderingContext2D, d: FilterLook): boolean {
  if (d.k * 12 < 4) {
    ctx.fillStyle = `rgba(${THEME.strokeRgb},0.08)`;
    ctx.fillRect(14, 16, d.w * 0.35, 12);
    ctx.fillRect(14, FILTER_HEAD_H + 6, d.w * 0.6, 14);
    return false;
  }
  ctx.textBaseline = "middle";
  funnel(ctx, 16, 14, 16, d.px);
  ctx.font = font(12.5, 600);
  ctx.fillStyle = THEME.ink;
  ctx.fillText("Filtro", 44, 22);
  ctx.font = font(11, 500);
  ctx.fillStyle = d.unbound || d.status === "error" ? THEME.danger : THEME.muted;
  ctx.fillText(fit(ctx, filterMeta(d), d.w - 58), 44, 40);
  ctx.beginPath();
  ctx.arc(d.w - 18, 22, 4, 0, Math.PI * 2);
  ctx.fillStyle = d.unbound ? THEME.faint : colorOf(d.status);
  ctx.fill();
  ctx.fillStyle = `rgba(${THEME.strokeRgb},0.08)`;
  ctx.fillRect(0, FILTER_HEAD_H - 0.5, d.w, Math.max(d.px, 0.5));
  if (d.chips || d.k < READABLE_K) chipRow(ctx, d);
  return false;
}

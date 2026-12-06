// A map's legend as a static key for exports: each channel or facet with the options the map shows.
import { THEME } from "../theme";
import type { BoardDoc, BoardNode } from "../board/document";
import type { Feeds } from "../board/feed";
import { font, fit } from "../board/kinds/draw";
import { legendTarget, selectedOf, type LegendIcon, type LegendImage, type LegendRow } from "../board/legend";
import { localConditions } from "../board/viewinputs";
import cond4 from "../ui/live/legend/codigo-negro.svg";
import cond3 from "../ui/live/legend/alerta-critica.svg";
import cond2 from "../ui/live/legend/comprometida.svg";
import cond1 from "../ui/live/legend/en-observacion.svg";
import cond6 from "../ui/live/legend/en-tratamiento.svg";
import cond0 from "../ui/live/legend/estable.svg";
import pinBlue from "../ui/live/legend/blue_pin.svg";
import pinYellow from "../ui/live/legend/yellow_pin.svg";
import pinRed from "../ui/live/legend/red_pin.svg";

const IMAGES: Record<LegendImage, string> = {
  cond_4: cond4, cond_3: cond3, cond_2: cond2, cond_1: cond1, cond_6: cond6, cond_0: cond0, conditions: cond3, pin_blue: pinBlue, pin_yellow: pinYellow, pin_red: pinRed,
};

export interface LegendItem {
  label: string;
  options: { label: string; icon: LegendIcon }[];
}

/** Each legend row with the options the map shows now: the chosen ones, or all when none is chosen. */
export function legendSelection(doc: BoardDoc, n: BoardNode, rows: LegendRow[], feeds: Feeds): LegendItem[] {
  return rows
    .map((row) => {
      const target = legendTarget(doc, n.id, row.scope);
      const conditions = target.kind === "filter" ? feeds.specOf(target.node).conditions : localConditions(feeds, n, row.scope);
      const chosen = selectedOf(row, conditions);
      const options = chosen.length ? row.options.filter((o) => chosen.includes(o.id)) : row.options;
      return { label: row.label, options: options.map((o) => ({ label: o.label, icon: o.icon })) };
    })
    .filter((r) => r.options.length > 0);
}

export type LegendImages = Map<LegendImage, HTMLImageElement>;

/** Loads the platform images `items` use. */
export async function legendIcons(items: LegendItem[]): Promise<LegendImages> {
  const ids = new Set(items.flatMap((r) => r.options.flatMap((o) => (o.icon.kind === "image" ? [o.icon.id] : []))));
  const out: LegendImages = new Map();
  await Promise.all(
    [...ids].map(async (id) => {
      const img = new Image();
      img.src = IMAGES[id];
      await img.decode().then(() => out.set(id, img), () => {});
    }),
  );
  return out;
}

const PAD = 8;
const ROW = 17;
const HEAD = 16;
const ICON = 13;

/** Initials of the first two words: "Geocerca interior" → "GI". */
const short = (label: string) =>
  label
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w.replace(/[^\p{L}\p{N}]/gu, "").charAt(0).toLocaleUpperCase("es"))
    .join("");

function drawIcon(ctx: CanvasRenderingContext2D, icon: LegendIcon, label: string, x: number, cy: number, images: LegendImages) {
  if (icon.kind === "image") {
    const img = images.get(icon.id);
    if (!img) return;
    const w = (ICON * (img.naturalWidth || 1)) / (img.naturalHeight || 1);
    ctx.drawImage(img, x + (ICON - w) / 2, cy - ICON / 2, w, ICON);
    return;
  }
  const r = ICON / 2 - 1;
  ctx.beginPath();
  ctx.arc(x + ICON / 2, cy, r, 0, Math.PI * 2);
  if (icon.color) {
    ctx.fillStyle = icon.color;
    ctx.fill();
    ctx.strokeStyle = THEME.card;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    return;
  }
  ctx.strokeStyle = THEME.muted;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.fillStyle = THEME.ink;
  ctx.font = font(5.5, 650);
  ctx.textAlign = "center";
  ctx.fillText(short(label) || "•", x + ICON / 2, cy + 0.3);
  ctx.textAlign = "left";
}

type LegendLine = { head: string } | { label: string; icon: LegendIcon };

/** The first lines that fit in `maxH`, and their height with the padding. */
function linesThatFit(lines: LegendLine[], maxH: number): { shown: LegendLine[]; h: number } {
  let h = PAD * 2;
  let shown = 0;
  for (const l of lines) {
    const step = "head" in l ? HEAD : ROW;
    if (h + step > maxH) break;
    h += step;
    shown++;
  }
  return { shown: lines.slice(0, shown), h };
}

function lineWidth(ctx: CanvasRenderingContext2D, l: LegendLine): number {
  if ("head" in l) {
    ctx.font = font(10.5, 650);
    return ctx.measureText(l.head).width;
  }
  ctx.font = font(11, 500);
  return ctx.measureText(l.label).width + ICON + 6;
}

/** Draws `items` as a key at the top left of `body`, cut to the rows that fit. */
export function drawLegend(ctx: CanvasRenderingContext2D, items: LegendItem[], body: { x: number; y: number; w: number; h: number }, images: LegendImages) {
  const maxW = Math.min(240, body.w * 0.5);
  const lines: LegendLine[] = items.flatMap((it) => [{ head: it.label }, ...it.options]);
  const { shown, h } = linesThatFit(lines, body.h - 40);
  if (shown.length < 2) return;
  ctx.save();
  ctx.font = font(11, 500);
  let w = 0;
  for (const l of shown) w = Math.max(w, lineWidth(ctx, l));
  w = Math.min(maxW, w + PAD * 2);
  const x = body.x + 10;
  let y = body.y + 10;
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, 8);
  ctx.fillStyle = THEME.card;
  ctx.globalAlpha *= 0.92;
  ctx.fill();
  ctx.globalAlpha /= 0.92;
  ctx.strokeStyle = `rgba(${THEME.strokeRgb},0.12)`;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  y += PAD;
  for (const l of shown) {
    if ("head" in l) {
      ctx.font = font(10.5, 650);
      ctx.fillStyle = THEME.muted;
      ctx.fillText(fit(ctx, l.head, w - PAD * 2), x + PAD, y + HEAD / 2);
      y += HEAD;
      continue;
    }
    drawIcon(ctx, l.icon, l.label, x + PAD, y + ROW / 2, images);
    ctx.font = font(11, 500);
    ctx.fillStyle = THEME.ink;
    ctx.fillText(fit(ctx, l.label, w - PAD * 2 - ICON - 6), x + PAD + ICON + 6, y + ROW / 2);
    y += ROW;
  }
  ctx.restore();
}

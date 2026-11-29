import { THEME } from "../../theme";
import { layoutNote, type Fill, type ImageSize, type Ink, type Layout, type Measure } from "./layout";
import { parseNote } from "./markdown";
import { inkOf, LINK_INK, markOf, noteStyle, type Color } from "./style";

/** Measures with `ctx`, setting its font only when it changes. */
export function canvasMeasure(ctx: CanvasRenderingContext2D): Measure {
  let font = "";
  return (f, s) => {
    if (f !== font) {
      ctx.font = f;
      font = f;
    }
    return ctx.measureText(s).width;
  };
}

/** The layout of a note's text and style in a w × h card; an empty note says so. */
export function layoutFor(text: string, spec: Record<string, unknown>, w: number, h: number, measure: Measure, imageSize: ImageSize): Layout {
  const empty = text.trim() === "";
  const blocks = empty ? [{ t: "p" as const, runs: [{ text: "Nota vacía" }], quote: 0 }] : parseNote(text);
  return layoutNote(blocks, noteStyle(spec), w, h, measure, imageSize, empty ? "faint" : "ink");
}

export interface PaintOptions {
  night: boolean;
  /** Draws bars instead of text: the note is too small on screen to read. */
  far: boolean;
  image: (name: string) => CanvasImageSource | null;
}

function ink(i: Ink, night: boolean): string {
  if (i === "ink") return THEME.noteInk;
  if (i === "muted") return THEME.muted;
  if (i === "faint") return THEME.faint;
  if (i === "link") return LINK_INK[night ? "night" : "day"];
  return inkOf(i, night);
}

function fill(f: Fill, night: boolean): string {
  if (f === "code") return `rgba(${THEME.strokeRgb},${night ? 0.1 : 0.05})`;
  if (f === "head") return `rgba(${THEME.strokeRgb},${night ? 0.07 : 0.035})`;
  if (f === "rule") return `rgba(${THEME.strokeRgb},0.14)`;
  if (f === "quote") return `rgba(${THEME.strokeRgb},0.16)`;
  return markOf(f.slice(5) as Color, night);
}

/** Draws a laid-out note in its card's coordinates. */
export function paintNote(ctx: CanvasRenderingContext2D, l: Layout, o: PaintOptions) {
  if (o.far) {
    ctx.fillStyle = `rgba(${THEME.strokeRgb},0.08)`;
    for (const b of l.bars) ctx.fillRect(b.x, b.y, b.w, b.h);
    return;
  }
  let font = "";
  ctx.textBaseline = "middle";
  for (const it of l.items) {
    switch (it.k) {
      case "box":
        ctx.fillStyle = fill(it.fill, o.night);
        if (it.r) {
          ctx.beginPath();
          ctx.roundRect(it.x, it.y, it.w, it.h, it.r);
          ctx.fill();
        } else ctx.fillRect(it.x, it.y, it.w, it.h);
        break;
      case "text": {
        if (it.font !== font) {
          font = it.font;
          ctx.font = font;
        }
        const c = ink(it.ink, o.night);
        ctx.fillStyle = c;
        ctx.fillText(it.text, it.x, it.y);
        if (it.strike || it.underline) {
          const t = Math.max(1, it.px / 14);
          ctx.fillRect(it.x, it.strike ? it.y : it.y + it.px * 0.55, it.w, t);
        }
        break;
      }
      case "check": {
        ctx.beginPath();
        ctx.roundRect(it.x, it.y, it.s, it.s, 3);
        if (it.done) {
          ctx.fillStyle = THEME.brandInk;
          ctx.fill();
          ctx.strokeStyle = THEME.card;
          ctx.lineWidth = it.s / 8;
          ctx.beginPath();
          ctx.moveTo(it.x + it.s * 0.25, it.y + it.s * 0.52);
          ctx.lineTo(it.x + it.s * 0.43, it.y + it.s * 0.7);
          ctx.lineTo(it.x + it.s * 0.76, it.y + it.s * 0.32);
          ctx.stroke();
        } else {
          ctx.strokeStyle = `rgba(${THEME.strokeRgb},0.35)`;
          ctx.lineWidth = Math.max(1, it.s / 12);
          ctx.stroke();
        }
        break;
      }
      case "img": {
        const img = o.image(it.name);
        if (img) {
          ctx.save();
          ctx.beginPath();
          ctx.roundRect(it.x, it.y, it.w, it.h, 4);
          ctx.clip();
          ctx.drawImage(img, it.x, it.y, it.w, it.h);
          ctx.restore();
        }
        break;
      }
      case "missing":
        ctx.fillStyle = `rgba(${THEME.strokeRgb},0.05)`;
        ctx.beginPath();
        ctx.roundRect(it.x, it.y, it.w, it.h, 4);
        ctx.fill();
        break;
    }
  }
}

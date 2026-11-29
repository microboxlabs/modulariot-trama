import type { Rect } from "../document";
import { assetName, type Block, type Inline, type TextRun } from "./markdown";
import { FAMILY, METRICS, MONO, type Color, type NoteStyle } from "./style";

export const PAD_X = 14;
export const PAD_TOP = 14;
export const PAD_BOTTOM = 12;

export type Ink = "ink" | "muted" | "faint" | "link" | Color;
export type Fill = "code" | "quote" | "rule" | "head" | `mark-${Color}`;

export type Item =
  | { k: "text"; x: number; y: number; w: number; text: string; font: string; ink: Ink; strike?: boolean; underline?: boolean; px: number }
  | { k: "box"; x: number; y: number; w: number; h: number; fill: Fill; r: number }
  | { k: "check"; x: number; y: number; s: number; done: boolean }
  | { k: "img"; x: number; y: number; w: number; h: number; name: string }
  | { k: "missing"; x: number; y: number; w: number; h: number };

export interface Layout {
  items: Item[];
  /** Grey bars in place of lines and pictures, for far zoom. */
  bars: Rect[];
  links: (Rect & { href: string })[];
  checks: (Rect & { line: number })[];
  cut: boolean;
}

export type Measure = (font: string, text: string) => number;
/** Natural size of a board image in CSS pixels, or null while it is not loaded. */
export type ImageSize = (name: string) => { w: number; h: number } | null;

const ELLIPSIS = "…";
const QUOTE_INDENT = 14;
const LIST_INDENT = 20;

interface Piece {
  text: string;
  run: TextRun;
  font: string;
  w: number;
  space: boolean;
}

interface Seg extends Piece {
  x: number;
}

const fontOf = (style: NoteStyle, px: number, bold: boolean, italic: boolean, mono = false) =>
  `${italic ? "italic " : ""}${bold ? 650 : style.font === "sans" ? 500 : 400} ${px}px ${mono ? MONO : FAMILY[style.font]}`;

const inkOf = (r: TextRun, base: Ink): Ink => (r.href ? "link" : r.color ?? base);

/** Lays a note's blocks out in a w × h card, in world units, cutting what does not fit. */
export function layoutNote(blocks: Block[], style: NoteStyle, w: number, h: number, measure: Measure, imageSize: ImageSize, baseInk: Ink = "ink"): Layout {
  const items: Item[] = [];
  const bars: Rect[] = [];
  const links: Layout["links"] = [];
  const checks: Layout["checks"] = [];
  const m = METRICS[style.size];
  const limit = h - PAD_BOTTOM;
  const fullW = Math.max(1, w - PAD_X * 2);
  let y = PAD_TOP;
  let cut = false;
  let last: { segs: Seg[]; items: Item[]; x0: number; y: number; right: number; px: number } | null = null;

  const pieces = (runs: Inline[], px: number, bold: boolean): (Piece | "br")[] => {
    const out: (Piece | "br")[] = [];
    for (const r of runs) {
      if ("br" in r) {
        out.push("br");
        continue;
      }
      if (!("text" in r)) continue;
      const font = r.code ? fontOf(style, px * 0.9, false, false, true) : fontOf(style, px, bold || !!r.bold, !!r.italic);
      for (const part of r.text.split(/(\s+)/)) {
        if (!part) continue;
        const space = /^\s+$/.test(part);
        out.push({ text: space ? " " : part, run: r, font, w: measure(font, space ? " " : part), space });
      }
    }
    return out;
  };

  const breakWord = (p: Piece, max: number): Piece[] => {
    const parts: Piece[] = [];
    let cur = "";
    for (const ch of p.text) {
      if (cur && measure(p.font, cur + ch) > max) {
        parts.push({ ...p, text: cur, w: measure(p.font, cur) });
        cur = ch;
      } else cur += ch;
    }
    if (cur) parts.push({ ...p, text: cur, w: measure(p.font, cur) });
    return parts;
  };

  const wrap = (list: (Piece | "br")[], max: number): Piece[][] => {
    const lines: Piece[][] = [];
    let line: Piece[] = [];
    let lw = 0;
    const end = () => {
      while (line.length && line[line.length - 1].space) line.pop();
      lines.push(line);
      line = [];
      lw = 0;
    };
    for (const p of list) {
      if (p === "br") {
        end();
        continue;
      }
      if (p.space) {
        if (line.length) {
          line.push(p);
          lw += p.w;
        }
        continue;
      }
      if (lw + p.w <= max) {
        line.push(p);
        lw += p.w;
        continue;
      }
      if (line.length) end();
      const parts = p.w <= max ? [p] : breakWord(p, max);
      parts.forEach((q, i) => {
        if (i > 0) end();
        line.push(q);
        lw = q.w;
      });
    }
    end();
    return lines;
  };

  /** Places wrapped lines; returns false once a line does not fit. */
  const place = (lines: Piece[][], x0: number, max: number, lineH: number, px: number, ink: Ink, align: NoteStyle["align"]): boolean => {
    for (const line of lines) {
      if (y + lineH > limit + 0.5) {
        cut = true;
        return false;
      }
      const lw = line.reduce((s, p) => s + p.w, 0);
      let x = x0 + (align === "center" ? (max - lw) / 2 : align === "right" ? max - lw : 0);
      const cy = y + lineH / 2;
      const segs: Seg[] = [];
      const lineItems: Item[] = [];
      for (const p of line) {
        const prev = segs.at(-1);
        if (prev && prev.run === p.run && prev.font === p.font) {
          prev.text += p.text;
          prev.w += p.w;
        } else segs.push({ ...p, x });
        x += p.w;
      }
      for (const s of segs) {
        const r = s.run;
        if (r.code) items.push({ k: "box", x: s.x - 2, y: cy - px * 0.62, w: s.w + 4, h: px * 1.24, fill: "code", r: 3 });
        else if (r.bg && !s.space) items.push({ k: "box", x: s.x - 1, y: cy - lineH / 2 + 1, w: s.w + 2, h: lineH - 2, fill: `mark-${r.bg}`, r: 2 });
        const it: Item = { k: "text", x: s.x, y: cy, w: s.w, text: s.text, font: s.font, ink: inkOf(r, ink), px, ...(r.strike ? { strike: true } : {}), ...(r.href ? { underline: true } : {}) };
        items.push(it);
        lineItems.push(it);
        if (r.href) links.push({ x: s.x, y: y, w: s.w, h: lineH, href: r.href });
      }
      if (lw > 0) bars.push({ x: segs[0]?.x ?? x0, y: cy - px * 0.4, w: lw, h: px * 0.8 });
      last = { segs, items: lineItems, x0, y: cy, right: x0 + max, px };
      y += lineH;
    }
    return true;
  };

  const gap = (b: Block, prev: Block | undefined) => {
    if (!prev) return 0;
    if (b.t === "li" && prev.t === "li") return Math.round(m.line * 0.15);
    if (b.t === "h") return Math.round(m.line * 0.7);
    return Math.round(m.line * 0.45);
  };

  let prev: Block | undefined;
  for (const b of blocks) {
    if (cut) break;
    y += gap(b, prev);
    prev = b;
    const qx = PAD_X + b.quote * QUOTE_INDENT;
    const qw = Math.max(1, fullW - b.quote * QUOTE_INDENT);
    const top = y;
    const ink: Ink = b.quote ? "muted" : baseInk;

    if (b.t === "p" || b.t === "h") {
      const scale = b.t === "h" ? [1.5, 1.25, 1.1][b.level - 1] : 1;
      const px = Math.round(m.px * scale);
      const lineH = Math.round(m.line * scale);
      place(wrap(pieces(b.runs, px, b.t === "h"), qw), qx, qw, lineH, px, ink, style.align);
    } else if (b.t === "li") {
      const indent = LIST_INDENT * (b.depth + 1);
      const x0 = qx + indent;
      const max = Math.max(1, qw - indent);
      if (y + m.line <= limit + 0.5 && b.marker) {
        if (b.check) {
          const s = Math.round(m.px * 0.95);
          const cx = x0 - s - 6;
          const cy = y + (m.line - s) / 2;
          items.push({ k: "check", x: cx, y: cy, s, done: b.check.done });
          checks.push({ x: cx - 3, y: cy - 3, w: s + 6, h: s + 6, line: b.check.line });
        } else {
          const font = fontOf(style, m.px, false, false);
          const mw = measure(font, b.marker);
          items.push({ k: "text", x: x0 - 6 - mw, y: y + m.line / 2, w: mw, text: b.marker, font, ink: "muted", px: m.px });
        }
      }
      place(wrap(pieces(b.runs, m.px, false), max), x0, max, m.line, m.px, b.check?.done ? "muted" : ink, "left");
    } else if (b.t === "code") {
      const px = Math.round(m.px * 0.88);
      const lineH = Math.round(px * 1.45);
      const pad = 8;
      const font = fontOf(style, px, false, false, true);
      const lines: Piece[][] = [];
      for (const raw of b.text.split("\n")) {
        const run: TextRun = { text: raw };
        const p: Piece = { text: raw, run, font, w: measure(font, raw), space: false };
        if (!raw) lines.push([]);
        else if (p.w <= qw - pad * 2) lines.push([p]);
        else lines.push(...breakWord(p, qw - pad * 2).map((q) => [q]));
      }
      const boxAt = items.length;
      y += pad;
      place(lines, qx + pad, qw - pad * 2, lineH, px, ink, "left");
      const bottom = Math.min(y + pad, limit);
      items.splice(boxAt, 0, { k: "box", x: qx, y: top, w: qw, h: bottom - top, fill: "code", r: 6 });
      y = bottom;
    } else if (b.t === "hr") {
      if (y + 9 > limit) cut = true;
      else {
        items.push({ k: "box", x: qx, y: y + 4, w: qw, h: 1, fill: "rule", r: 0 });
        y += 9;
      }
    } else if (b.t === "img") {
      const name = assetName(b.src);
      if (!name) {
        const label = `Imagen: ${b.alt || hostOf(b.src)}`;
        place(wrap(pieces([{ text: `▧ ${label}`, href: /^https?:/i.test(b.src) ? b.src : undefined }], m.px, false), qw), qx, qw, m.line, m.px, ink, style.align);
      } else {
        const size = imageSize(name);
        const iw = size ? Math.min(qw, size.w) : qw;
        const ih = size ? (size.h * iw) / Math.max(1, size.w) : Math.min(qw * 0.6, 160);
        const x = qx + (style.align === "center" ? (qw - iw) / 2 : style.align === "right" ? qw - iw : 0);
        if (y >= limit) cut = true;
        else {
          items.push(size ? { k: "img", x, y, w: iw, h: ih, name } : { k: "missing", x, y, w: iw, h: ih });
          bars.push({ x, y, w: iw, h: Math.min(ih, limit - y) });
          y += ih;
          last = null;
          if (y > limit) cut = true;
        }
      }
    } else if (b.t === "table") {
      const cols = Math.max(b.head.length, ...b.rows.map((r) => r.length), 1);
      const cw = qw / cols;
      const px = Math.round(m.px * 0.9);
      const lineH = Math.round(m.line * 0.9);
      const pad = 5;
      const rows = [b.head, ...b.rows];
      for (let ri = 0; ri < rows.length && !cut; ri++) {
        const row = rows[ri];
        const wrapped = Array.from({ length: cols }, (_, ci) => wrap(pieces(row[ci] ?? [], px, ri === 0), Math.max(1, cw - pad * 2)));
        const rh = Math.max(1, ...wrapped.map((l) => l.length)) * lineH + pad * 2;
        if (y + Math.min(rh, lineH + pad * 2) > limit + 0.5) {
          cut = true;
          break;
        }
        const rowTop = y;
        if (ri === 0) items.push({ k: "box", x: qx, y: rowTop, w: qw, h: rh, fill: "head", r: 0 });
        let bottom = rowTop;
        for (let ci = 0; ci < cols; ci++) {
          y = rowTop + pad;
          place(wrapped[ci], qx + ci * cw + pad, cw - pad * 2, lineH, px, ink, b.align[ci] ?? "left");
          bottom = Math.max(bottom, y + pad);
          cut = false;
        }
        y = Math.min(rowTop + rh, Math.max(bottom, rowTop + lineH + pad * 2));
        items.push({ k: "box", x: qx, y: y - 0.5, w: qw, h: 1, fill: "rule", r: 0 });
        if (ri === 0) items.push({ k: "box", x: qx, y: rowTop - 0.5, w: qw, h: 1, fill: "rule", r: 0 });
        if (rowTop + rh > limit) cut = true;
      }
    }
    if (b.quote && y > top) items.push({ k: "box", x: PAD_X + (b.quote - 1) * QUOTE_INDENT, y: top, w: 3, h: Math.min(y, limit) - top, fill: "quote", r: 1.5 });
  }
  if (cut && last) addEllipsis(last, items, measure);
  return { items, bars, links, checks, cut };
}

function addEllipsis(last: { items: Item[]; right: number; y: number; px: number }, items: Item[], measure: Measure) {
  const texts = last.items.filter((i): i is Extract<Item, { k: "text" }> => i.k === "text");
  const tail = texts.at(-1);
  if (!tail) return;
  const ew = measure(tail.font, ELLIPSIS);
  while (tail.text && tail.x + tail.w + ew > last.right) {
    tail.text = tail.text.slice(0, -1);
    tail.w = measure(tail.font, tail.text);
  }
  tail.text = tail.text.trimEnd();
  tail.w = measure(tail.font, tail.text);
  items.push({ ...tail, x: tail.x + tail.w, w: ew, text: ELLIPSIS, strike: false, underline: false });
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url.slice(0, 40);
  }
}

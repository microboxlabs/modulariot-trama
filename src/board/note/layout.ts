import type { Rect } from "../document";
import { breakParts, isSpace } from "../text";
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

function weightOf(style: NoteStyle, bold: boolean): number {
  if (bold) return 650;
  return style.font === "sans" ? 500 : 400;
}

const fontOf = (style: NoteStyle, px: number, bold: boolean, italic: boolean, mono = false) =>
  `${italic ? "italic " : ""}${weightOf(style, bold)} ${px}px ${mono ? MONO : FAMILY[style.font]}`;

const inkOf = (r: TextRun, base: Ink): Ink => (r.href ? "link" : r.color ?? base);

function alignOffset(align: NoteStyle["align"], room: number): number {
  if (align === "center") return room / 2;
  if (align === "right") return room;
  return 0;
}

/** Joins neighbouring pieces of the same run and font, starting at x. */
function mergeSegs(line: Piece[], x: number): Seg[] {
  const segs: Seg[] = [];
  for (const p of line) {
    const prev = segs.at(-1);
    if (prev?.run === p.run && prev.font === p.font) {
      prev.text += p.text;
      prev.w += p.w;
    } else segs.push({ ...p, x });
    x += p.w;
  }
  return segs;
}

type Metrics = (typeof METRICS)[keyof typeof METRICS];
type LastLine = { segs: Seg[]; items: Item[]; x0: number; y: number; right: number; px: number };
type ListBlock = Extract<Block, { t: "li" }>;
type TableBlock = Extract<Block, { t: "table" }>;
type TableGrid = { qx: number; qw: number; cw: number; lineH: number; px: number; pad: number; rh: number };

class NoteLayouter {
  readonly items: Item[] = [];
  readonly bars: Rect[] = [];
  readonly links: Layout["links"] = [];
  readonly checks: Layout["checks"] = [];
  readonly m: Metrics;
  y = PAD_TOP;
  cut = false;
  last: LastLine | null = null;

  constructor(
    private readonly style: NoteStyle,
    private readonly limit: number,
    private readonly measure: Measure,
    private readonly imageSize: ImageSize,
  ) {
    this.m = METRICS[style.size];
  }

  private pieces(runs: Inline[], px: number, bold: boolean): (Piece | "br")[] {
    const out: (Piece | "br")[] = [];
    for (const r of runs) {
      if ("br" in r) out.push("br");
      else if ("text" in r) out.push(...this.runPieces(r, px, bold));
    }
    return out;
  }

  private runPieces(r: TextRun, px: number, bold: boolean): Piece[] {
    const font = r.code ? fontOf(this.style, px * 0.9, false, false, true) : fontOf(this.style, px, bold || !!r.bold, !!r.italic);
    const out: Piece[] = [];
    for (const part of breakParts(r.text)) {
      const space = isSpace(part);
      const text = space ? " " : part;
      out.push({ text, run: r, font, w: this.measure(font, text), space });
    }
    return out;
  }

  private breakWord(p: Piece, max: number): Piece[] {
    const parts: Piece[] = [];
    let cur = "";
    for (const ch of p.text) {
      if (cur && this.measure(p.font, cur + ch) > max) {
        parts.push({ ...p, text: cur, w: this.measure(p.font, cur) });
        cur = ch;
      } else cur += ch;
    }
    if (cur) parts.push({ ...p, text: cur, w: this.measure(p.font, cur) });
    return parts;
  }

  private wrap(list: (Piece | "br")[], max: number): Piece[][] {
    const lines: Piece[][] = [];
    let line: Piece[] = [];
    let lw = 0;
    const end = () => {
      while (line.at(-1)?.space) line.pop();
      lines.push(line);
      line = [];
      lw = 0;
    };
    const add = (q: Piece) => {
      line.push(q);
      lw += q.w;
    };
    for (const p of list) {
      if (p === "br") end();
      else if (p.space) {
        if (line.length) add(p);
      } else if (lw + p.w <= max) add(p);
      else {
        if (line.length) end();
        const parts = p.w <= max ? [p] : this.breakWord(p, max);
        parts.forEach((q, i) => {
          if (i > 0) end();
          add(q);
        });
      }
    }
    end();
    return lines;
  }

  /** Places wrapped lines, stopping at the first line that does not fit. */
  private place(lines: Piece[][], x0: number, max: number, lineH: number, px: number, ink: Ink, align: NoteStyle["align"]) {
    for (const line of lines) {
      if (this.y + lineH > this.limit + 0.5) {
        this.cut = true;
        return;
      }
      this.placeLine(line, x0, max, lineH, px, ink, align);
      this.y += lineH;
    }
  }

  private placeLine(line: Piece[], x0: number, max: number, lineH: number, px: number, ink: Ink, align: NoteStyle["align"]) {
    const lw = line.reduce((s, p) => s + p.w, 0);
    const segs = mergeSegs(line, x0 + alignOffset(align, max - lw));
    const cy = this.y + lineH / 2;
    const lineItems = segs.map((s) => this.placeSeg(s, cy, lineH, px, ink));
    if (lw > 0) this.bars.push({ x: segs[0]?.x ?? x0, y: cy - px * 0.4, w: lw, h: px * 0.8 });
    this.last = { segs, items: lineItems, x0, y: cy, right: x0 + max, px };
  }

  private placeSeg(s: Seg, cy: number, lineH: number, px: number, ink: Ink): Item {
    const r = s.run;
    if (r.code) this.items.push({ k: "box", x: s.x - 2, y: cy - px * 0.62, w: s.w + 4, h: px * 1.24, fill: "code", r: 3 });
    else if (r.bg && !s.space) this.items.push({ k: "box", x: s.x - 1, y: cy - lineH / 2 + 1, w: s.w + 2, h: lineH - 2, fill: `mark-${r.bg}`, r: 2 });
    const it: Item = { k: "text", x: s.x, y: cy, w: s.w, text: s.text, font: s.font, ink: inkOf(r, ink), px, ...(r.strike ? { strike: true } : {}), ...(r.href ? { underline: true } : {}) };
    this.items.push(it);
    if (r.href) this.links.push({ x: s.x, y: this.y, w: s.w, h: lineH, href: r.href });
    return it;
  }

  block(b: Block, qx: number, qw: number, ink: Ink) {
    switch (b.t) {
      case "p":
      case "h": {
        const scale = b.t === "h" ? [1.5, 1.25, 1.1][b.level - 1] : 1;
        const px = Math.round(this.m.px * scale);
        const lineH = Math.round(this.m.line * scale);
        this.place(this.wrap(this.pieces(b.runs, px, b.t === "h"), qw), qx, qw, lineH, px, ink, this.style.align);
        break;
      }
      case "li":
        this.listItem(b, qx, qw, ink);
        break;
      case "code":
        this.code(b.text, qx, qw, ink);
        break;
      case "hr":
        this.rule(qx, qw);
        break;
      case "img":
        this.image(b.src, b.alt, qx, qw, ink);
        break;
      case "table":
        this.table(b, qx, qw, ink);
        break;
    }
  }

  private listItem(b: ListBlock, qx: number, qw: number, ink: Ink) {
    const m = this.m;
    const indent = LIST_INDENT * (b.depth + 1);
    const x0 = qx + indent;
    const max = Math.max(1, qw - indent);
    if (this.y + m.line <= this.limit + 0.5 && b.marker) this.marker(b, x0);
    this.place(this.wrap(this.pieces(b.runs, m.px, false), max), x0, max, m.line, m.px, b.check?.done ? "muted" : ink, "left");
  }

  private marker(b: ListBlock, x0: number) {
    const m = this.m;
    if (b.check) {
      const s = Math.round(m.px * 0.95);
      const cx = x0 - s - 6;
      const cy = this.y + (m.line - s) / 2;
      this.items.push({ k: "check", x: cx, y: cy, s, done: b.check.done });
      this.checks.push({ x: cx - 3, y: cy - 3, w: s + 6, h: s + 6, line: b.check.line });
      return;
    }
    const font = fontOf(this.style, m.px, false, false);
    const mw = this.measure(font, b.marker);
    this.items.push({ k: "text", x: x0 - 6 - mw, y: this.y + m.line / 2, w: mw, text: b.marker, font, ink: "muted", px: m.px });
  }

  private code(text: string, qx: number, qw: number, ink: Ink) {
    const px = Math.round(this.m.px * 0.88);
    const lineH = Math.round(px * 1.45);
    const pad = 8;
    const room = qw - pad * 2;
    const font = fontOf(this.style, px, false, false, true);
    const lines: Piece[][] = [];
    for (const raw of text.split("\n")) {
      const p: Piece = { text: raw, run: { text: raw }, font, w: this.measure(font, raw), space: false };
      if (!raw) lines.push([]);
      else if (p.w <= room) lines.push([p]);
      else lines.push(...this.breakWord(p, room).map((q) => [q]));
    }
    const top = this.y;
    const boxAt = this.items.length;
    this.y += pad;
    this.place(lines, qx + pad, room, lineH, px, ink, "left");
    const bottom = Math.min(this.y + pad, this.limit);
    this.items.splice(boxAt, 0, { k: "box", x: qx, y: top, w: qw, h: bottom - top, fill: "code", r: 6 });
    this.y = bottom;
  }

  private rule(qx: number, qw: number) {
    if (this.y + 9 > this.limit) {
      this.cut = true;
      return;
    }
    this.items.push({ k: "box", x: qx, y: this.y + 4, w: qw, h: 1, fill: "rule", r: 0 });
    this.y += 9;
  }

  private image(src: string, alt: string, qx: number, qw: number, ink: Ink) {
    const m = this.m;
    const name = assetName(src);
    if (!name) {
      const label = `Imagen: ${alt || hostOf(src)}`;
      const href = /^https?:/i.test(src) ? src : undefined;
      this.place(this.wrap(this.pieces([{ text: `▧ ${label}`, href }], m.px, false), qw), qx, qw, m.line, m.px, ink, this.style.align);
      return;
    }
    const size = this.imageSize(name);
    const iw = size ? Math.min(qw, size.w) : qw;
    const ih = size ? (size.h * iw) / Math.max(1, size.w) : Math.min(qw * 0.6, 160);
    const x = qx + alignOffset(this.style.align, qw - iw);
    const y = this.y;
    if (y >= this.limit) {
      this.cut = true;
      return;
    }
    this.items.push(size ? { k: "img", x, y, w: iw, h: ih, name } : { k: "missing", x, y, w: iw, h: ih });
    this.bars.push({ x, y, w: iw, h: Math.min(ih, this.limit - y) });
    this.y += ih;
    this.last = null;
    if (this.y > this.limit) this.cut = true;
  }

  private table(b: TableBlock, qx: number, qw: number, ink: Ink) {
    const cols = Math.max(b.head.length, ...b.rows.map((r) => r.length), 1);
    const cw = qw / cols;
    const px = Math.round(this.m.px * 0.9);
    const lineH = Math.round(this.m.line * 0.9);
    const pad = 5;
    const rows = [b.head, ...b.rows];
    for (let ri = 0; ri < rows.length && !this.cut; ri++) {
      const row = rows[ri];
      const wrapped = Array.from({ length: cols }, (_, ci) => this.wrap(this.pieces(row[ci] ?? [], px, ri === 0), Math.max(1, cw - pad * 2)));
      const rh = Math.max(1, ...wrapped.map((l) => l.length)) * lineH + pad * 2;
      if (this.y + Math.min(rh, lineH + pad * 2) > this.limit + 0.5) {
        this.cut = true;
        return;
      }
      this.tableRow(wrapped, ri === 0, { qx, qw, cw, lineH, px, pad, rh }, b.align, ink);
    }
  }

  private tableRow(wrapped: Piece[][][], head: boolean, g: TableGrid, align: TableBlock["align"], ink: Ink) {
    const rowTop = this.y;
    if (head) this.items.push({ k: "box", x: g.qx, y: rowTop, w: g.qw, h: g.rh, fill: "head", r: 0 });
    let bottom = rowTop;
    wrapped.forEach((lines, ci) => {
      this.y = rowTop + g.pad;
      this.place(lines, g.qx + ci * g.cw + g.pad, g.cw - g.pad * 2, g.lineH, g.px, ink, align[ci] ?? "left");
      bottom = Math.max(bottom, this.y + g.pad);
      this.cut = false;
    });
    this.y = Math.min(rowTop + g.rh, Math.max(bottom, rowTop + g.lineH + g.pad * 2));
    this.items.push({ k: "box", x: g.qx, y: this.y - 0.5, w: g.qw, h: 1, fill: "rule", r: 0 });
    if (head) this.items.push({ k: "box", x: g.qx, y: rowTop - 0.5, w: g.qw, h: 1, fill: "rule", r: 0 });
    if (rowTop + g.rh > this.limit) this.cut = true;
  }
}

function gap(b: Block, prev: Block | undefined, m: Metrics): number {
  if (!prev) return 0;
  if (b.t === "li" && prev.t === "li") return Math.round(m.line * 0.15);
  if (b.t === "h") return Math.round(m.line * 0.7);
  return Math.round(m.line * 0.45);
}

/** Lays a note's blocks out in a w × h card, in world units, cutting what does not fit. */
export function layoutNote(blocks: Block[], style: NoteStyle, w: number, h: number, measure: Measure, imageSize: ImageSize, baseInk: Ink = "ink"): Layout {
  const limit = h - PAD_BOTTOM;
  const l = new NoteLayouter(style, limit, measure, imageSize);
  const fullW = Math.max(1, w - PAD_X * 2);
  let prev: Block | undefined;
  for (const b of blocks) {
    if (l.cut) break;
    l.y += gap(b, prev, l.m);
    prev = b;
    const qx = PAD_X + b.quote * QUOTE_INDENT;
    const qw = Math.max(1, fullW - b.quote * QUOTE_INDENT);
    const top = l.y;
    l.block(b, qx, qw, b.quote ? "muted" : baseInk);
    if (b.quote && l.y > top) l.items.push({ k: "box", x: PAD_X + (b.quote - 1) * QUOTE_INDENT, y: top, w: 3, h: Math.min(l.y, limit) - top, fill: "quote", r: 1.5 });
  }
  if (l.cut && l.last) addEllipsis(l.last, l.items, measure);
  return { items: l.items, bars: l.bars, links: l.links, checks: l.checks, cut: l.cut };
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

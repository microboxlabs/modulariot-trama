// A CanvasRenderingContext2D stand-in that writes SVG: the subset of the canvas API the board's drawing code calls.
import { pathData } from "../board/svgpath";

type M = [number, number, number, number, number, number];
type Pt = [number, number];

const ID: M = [1, 0, 0, 1, 0, 0];
const mul = (m: M, n: M): M => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];
const apply = (m: M, x: number, y: number): Pt => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const scaleOf = (m: M) => Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));

const n3 = (v: number) => String(Math.round(v * 1000) / 1000);
const matrix = (m: M) => `matrix(${m.map((v) => String(Number(v.toPrecision(10)))).join(" ")})`;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");

interface Rgba {
  color: string;
  alpha: number;
}

const hex2 = (v: number) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0");

function hexColor(t: string): Rgba | null {
  const m = /^#([0-9a-f]{3,8})$/.exec(t);
  if (!m) return null;
  let h = m[1];
  if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join("");
  if (h.length === 6) return { color: `#${h}`, alpha: 1 };
  if (h.length === 8) return { color: `#${h.slice(0, 6)}`, alpha: Number.parseInt(h.slice(6), 16) / 255 };
  return null;
}

/** A number or a percentage of `full`. */
const amount = (p: string, full: number) => (p.endsWith("%") ? (Number.parseFloat(p) * full) / 100 : Number.parseFloat(p));

function rgbColor(t: string): Rgba | null {
  const m = /^rgba?\(([^)]*)\)$/.exec(t);
  if (!m) return null;
  const parts = m[1].split(/[\s,/]+/).filter(Boolean);
  const ch = parts.slice(0, 3).map((p) => amount(p, 255));
  const a = parts[3] === undefined ? 1 : amount(parts[3], 1);
  if (ch.every(Number.isFinite) && Number.isFinite(a)) return { color: `#${ch.map(hex2).join("")}`, alpha: a };
  return null;
}

/** A CSS colour as `#rrggbb` and an alpha, for SVG viewers that do not read rgba(). Unknown forms pass through. */
export function parseColor(s: string): Rgba {
  const t = s.trim().toLowerCase();
  if (t === "transparent") return { color: "#000000", alpha: 0 };
  return hexColor(t) ?? rgbColor(t) ?? { color: s, alpha: 1 };
}

interface Stop {
  offset: number;
  color: string;
}

class Gradient {
  readonly stops: Stop[] = [];
  constructor(
    readonly kind: "linear" | "radial",
    readonly coords: number[],
  ) {}
  addColorStop(offset: number, color: string) {
    this.stops.push({ offset, color });
  }
}

type Paint = string | Gradient;

interface State {
  m: M;
  fillStyle: Paint;
  strokeStyle: Paint;
  lineWidth: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  miterLimit: number;
  globalAlpha: number;
  globalCompositeOperation: string;
  font: string;
  textAlign: CanvasTextAlign;
  textBaseline: CanvasTextBaseline;
  dash: number[];
  lineDashOffset: number;
  shadowColor: string;
  shadowBlur: number;
  shadowOffsetX: number;
  shadowOffsetY: number;
  clip: string | null;
}

/** Text metrics the SVG needs, measured where fonts are loaded. */
export interface TextMeasure {
  measure(font: string, text: string): TextMetrics;
  /** Distance from the `baseline` position down to the alphabetic baseline, for `font`. */
  shift(font: string, baseline: CanvasTextBaseline): number;
}

/** A font as SVG attributes: its family list and the CSS size, weight and style. */
export interface FontParts {
  family: string;
  size: number;
  weight: string;
  style: string;
}

const FONT_WORD = /^(?:italic|oblique|normal|bold|bolder|lighter|small-caps|\d{1,4})$/i;
const FONT_SIZE = /^([\d.]+)px(?:\/\S+)?$/i;

/** Style and weight words, then the size, then the family list, as in a canvas font. */
export function parseFont(font: string): FontParts {
  const t = font.trim();
  const words: string[] = [];
  for (const token of t.matchAll(/\S+/g)) {
    if (FONT_WORD.test(token[0])) {
      words.push(token[0]);
      continue;
    }
    const size = FONT_SIZE.exec(token[0]);
    const family = t.slice(token.index + token[0].length).trim();
    if (!size || !family) break;
    const weight = words.find((w) => /^\d+$/.test(w)) ?? (words.includes("bold") ? "700" : "400");
    const style = words.includes("italic") || words.includes("oblique") ? "italic" : "normal";
    return { family, size: Number.parseFloat(size[1]), weight, style };
  }
  return { family: "sans-serif", size: 10, weight: "400", style: "normal" };
}

type Image = CanvasImageSource;

/** Top-left, top-right, bottom-right and bottom-left radii from the one to four values roundRect takes. */
function corners(list: number[]): number[] {
  if (list.length >= 4) return list;
  if (list.length === 3) return [list[0], list[1], list[2], list[1]];
  if (list.length === 2) return [list[0], list[1], list[0], list[1]];
  const r = list[0] ?? 0;
  return [r, r, r, r];
}

function textAnchor(align: CanvasTextAlign): string {
  if (align === "center") return "middle";
  return align === "right" || align === "end" ? "end" : "start";
}

export interface SvgImage {
  id: string;
  source: Image;
  w: number;
  h: number;
}

interface Element {
  clip: string | null;
  svg: string;
}

const sizeOf = (img: Image): [number, number] => {
  const i = img as { naturalWidth?: number; naturalHeight?: number; width?: number | SVGAnimatedLength; height?: number | SVGAnimatedLength };
  const w = i.naturalWidth || (typeof i.width === "number" ? i.width : 0);
  const h = i.naturalHeight || (typeof i.height === "number" ? i.height : 0);
  return [w || 1, h || 1];
};

/** Writes what canvas code draws as SVG elements in the coordinates it was given at the identity transform. */
export class SvgContext {
  private s: State;
  private readonly stack: State[] = [];
  private path: string[] = [];
  private start: Pt | null = null;
  private current: Pt | null = null;
  private readonly elements: Element[] = [];
  private readonly defs: string[] = [];
  private readonly images = new Map<Image, SvgImage>();
  private readonly filters = new Map<string, string>();
  private next = 0;
  /** Every font string text was drawn with, so the caller can embed what it used. */
  readonly fonts = new Map<string, Set<string>>();
  imageSmoothingEnabled = true;
  imageSmoothingQuality: ImageSmoothingQuality = "high";
  filter = "none";
  direction: CanvasDirection = "ltr";
  readonly canvas: { width: number; height: number };

  constructor(
    width: number,
    height: number,
    private readonly text: TextMeasure,
    /** The font family SVG text names for a family list the code set. */
    private readonly family: (family: string) => string = (f) => f,
    /** Put before every id, so several SVGs can sit in one HTML page. */
    private readonly idPrefix = "",
  ) {
    this.canvas = { width, height };
    this.s = {
      m: [...ID],
      fillStyle: "#000000",
      strokeStyle: "#000000",
      lineWidth: 1,
      lineCap: "butt",
      lineJoin: "miter",
      miterLimit: 10,
      globalAlpha: 1,
      globalCompositeOperation: "source-over",
      font: "10px sans-serif",
      textAlign: "start",
      textBaseline: "alphabetic",
      dash: [],
      lineDashOffset: 0,
      shadowColor: "rgba(0, 0, 0, 0)",
      shadowBlur: 0,
      shadowOffsetX: 0,
      shadowOffsetY: 0,
      clip: null,
    };
  }

  private id(prefix: string) {
    return `${this.idPrefix}${prefix}${++this.next}`;
  }

  get fillStyle(): Paint { return this.s.fillStyle; }
  set fillStyle(v: Paint) { this.s.fillStyle = v; }
  get strokeStyle(): Paint { return this.s.strokeStyle; }
  set strokeStyle(v: Paint) { this.s.strokeStyle = v; }
  get lineWidth() { return this.s.lineWidth; }
  set lineWidth(v: number) { if (Number.isFinite(v) && v > 0) this.s.lineWidth = v; }
  get lineCap() { return this.s.lineCap; }
  set lineCap(v: CanvasLineCap) { this.s.lineCap = v; }
  get lineJoin() { return this.s.lineJoin; }
  set lineJoin(v: CanvasLineJoin) { this.s.lineJoin = v; }
  get miterLimit() { return this.s.miterLimit; }
  set miterLimit(v: number) { this.s.miterLimit = v; }
  get globalAlpha() { return this.s.globalAlpha; }
  set globalAlpha(v: number) { if (Number.isFinite(v) && v >= 0 && v <= 1) this.s.globalAlpha = v; }
  get globalCompositeOperation() { return this.s.globalCompositeOperation; }
  set globalCompositeOperation(v: string) { this.s.globalCompositeOperation = v; }
  get font() { return this.s.font; }
  set font(v: string) { this.s.font = v; }
  get textAlign() { return this.s.textAlign; }
  set textAlign(v: CanvasTextAlign) { this.s.textAlign = v; }
  get textBaseline() { return this.s.textBaseline; }
  set textBaseline(v: CanvasTextBaseline) { this.s.textBaseline = v; }
  get lineDashOffset() { return this.s.lineDashOffset; }
  set lineDashOffset(v: number) { this.s.lineDashOffset = v; }
  get shadowColor() { return this.s.shadowColor; }
  set shadowColor(v: string) { this.s.shadowColor = v; }
  get shadowBlur() { return this.s.shadowBlur; }
  set shadowBlur(v: number) { this.s.shadowBlur = v; }
  get shadowOffsetX() { return this.s.shadowOffsetX; }
  set shadowOffsetX(v: number) { this.s.shadowOffsetX = v; }
  get shadowOffsetY() { return this.s.shadowOffsetY; }
  set shadowOffsetY(v: number) { this.s.shadowOffsetY = v; }

  save() {
    this.stack.push({ ...this.s, m: [...this.s.m] as M, dash: [...this.s.dash] });
  }

  restore() {
    const s = this.stack.pop();
    if (s) this.s = s;
  }

  setLineDash(d: number[]) {
    if (d.every((v) => Number.isFinite(v) && v >= 0)) this.s.dash = d.length % 2 ? [...d, ...d] : [...d];
  }

  getLineDash() {
    return [...this.s.dash];
  }

  // transforms

  setTransform(a: number | DOMMatrix2DInit = 1, b = 0, c = 0, d = 1, e = 0, f = 0) {
    if (typeof a === "object") this.s.m = [a.a ?? 1, a.b ?? 0, a.c ?? 0, a.d ?? 1, a.e ?? 0, a.f ?? 0];
    else this.s.m = [a, b, c, d, e, f];
  }

  getTransform() {
    const [a, b, c, d, e, f] = this.s.m;
    return { a, b, c, d, e, f, is2D: true };
  }

  resetTransform() {
    this.s.m = [...ID];
  }

  transform(a: number, b: number, c: number, d: number, e: number, f: number) {
    this.s.m = mul(this.s.m, [a, b, c, d, e, f]);
  }

  translate(x: number, y: number) {
    this.transform(1, 0, 0, 1, x, y);
  }

  scale(x: number, y: number) {
    this.transform(x, 0, 0, y, 0, 0);
  }

  rotate(a: number) {
    const c = Math.cos(a);
    const s = Math.sin(a);
    this.transform(c, s, -s, c, 0, 0);
  }

  // the current path, kept in output coordinates

  beginPath() {
    this.path = [];
    this.start = null;
    this.current = null;
  }

  private to(cmd: "M" | "L", p: Pt) {
    this.path.push(`${cmd}${n3(p[0])} ${n3(p[1])}`);
    if (cmd === "M") this.start = p;
    this.current = p;
  }

  moveTo(x: number, y: number) {
    this.to("M", apply(this.s.m, x, y));
  }

  lineTo(x: number, y: number) {
    this.to(this.current ? "L" : "M", apply(this.s.m, x, y));
  }

  closePath() {
    if (!this.current) return;
    this.path.push("Z");
    this.current = this.start;
  }

  bezierCurveTo(x1: number, y1: number, x2: number, y2: number, x: number, y: number) {
    if (!this.current) this.moveTo(x1, y1);
    const m = this.s.m;
    const [a, b, c] = [apply(m, x1, y1), apply(m, x2, y2), apply(m, x, y)];
    this.path.push(`C${n3(a[0])} ${n3(a[1])} ${n3(b[0])} ${n3(b[1])} ${n3(c[0])} ${n3(c[1])}`);
    this.current = c;
  }

  quadraticCurveTo(cx: number, cy: number, x: number, y: number) {
    if (!this.current) this.moveTo(cx, cy);
    const m = this.s.m;
    const [a, b] = [apply(m, cx, cy), apply(m, x, y)];
    this.path.push(`Q${n3(a[0])} ${n3(a[1])} ${n3(b[0])} ${n3(b[1])}`);
    this.current = b;
  }

  arc(x: number, y: number, r: number, a0: number, a1: number, ccw = false) {
    this.ellipse(x, y, r, r, 0, a0, a1, ccw);
  }

  ellipse(...args: Parameters<CanvasRenderingContext2D["ellipse"]>) {
    const [x, y, rx, ry, rot, a0, a1, ccw = false] = args;
    const tau = Math.PI * 2;
    let sweep = a1 - a0;
    if (!ccw && sweep >= tau) sweep = tau;
    else if (ccw && -sweep >= tau) sweep = -tau;
    else {
      sweep %= tau;
      if (!ccw && sweep < 0) sweep += tau;
      if (ccw && sweep > 0) sweep -= tau;
    }
    const local: M = mul(this.s.m, [Math.cos(rot), Math.sin(rot), -Math.sin(rot), Math.cos(rot), x, y]);
    const at = (t: number): Pt => apply(local, rx * Math.cos(t), ry * Math.sin(t));
    const first = at(a0);
    this.to(this.current ? "L" : "M", first);
    const parts = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 2) - 1e-9));
    const step = sweep / parts;
    const k = (4 / 3) * Math.tan(step / 4);
    let t = a0;
    for (let i = 0; i < parts; i++) {
      const t2 = t + step;
      const c1 = apply(local, rx * (Math.cos(t) - k * Math.sin(t)), ry * (Math.sin(t) + k * Math.cos(t)));
      const c2 = apply(local, rx * (Math.cos(t2) + k * Math.sin(t2)), ry * (Math.sin(t2) - k * Math.cos(t2)));
      const p = at(t2);
      this.path.push(`C${n3(c1[0])} ${n3(c1[1])} ${n3(c2[0])} ${n3(c2[1])} ${n3(p[0])} ${n3(p[1])}`);
      this.current = p;
      t = t2;
    }
  }

  rect(x: number, y: number, w: number, h: number) {
    this.moveTo(x, y);
    this.lineTo(x + w, y);
    this.lineTo(x + w, y + h);
    this.lineTo(x, y + h);
    this.closePath();
  }

  roundRect(x: number, y: number, w: number, h: number, radii: number | DOMPointInit | (number | DOMPointInit)[] = 0) {
    const list = (Array.isArray(radii) ? radii : [radii]).map((r) => (typeof r === "number" ? r : (r.x ?? 0)));
    const [tl, tr, br, bl] = corners(list);
    const aw = Math.abs(w);
    const ah = Math.abs(h);
    const f = Math.min(1, aw / (tl + tr || 1), aw / (bl + br || 1), ah / (tl + bl || 1), ah / (tr + br || 1));
    const [a, b, c, d] = [tl * f, tr * f, br * f, bl * f];
    const hp = Math.PI / 2;
    this.moveTo(x + a, y);
    this.lineTo(x + w - b, y);
    if (b) this.ellipse(x + w - b, y + b, b, b, 0, -hp, 0);
    this.lineTo(x + w, y + h - c);
    if (c) this.ellipse(x + w - c, y + h - c, c, c, 0, 0, hp);
    this.lineTo(x + d, y + h);
    if (d) this.ellipse(x + d, y + h - d, d, d, 0, hp, Math.PI);
    this.lineTo(x, y + a);
    if (a) this.ellipse(x + a, y + a, a, a, 0, Math.PI, Math.PI * 1.5);
    this.closePath();
    this.moveTo(x, y);
  }

  // painting

  private paint(p: Paint, alpha: number, m: M): { value: string; opacity: number } {
    if (typeof p === "string") {
      const c = parseColor(p);
      return { value: c.color, opacity: c.alpha * alpha };
    }
    const id = this.id("g");
    const stops = p.stops
      .map((st) => {
        const c = parseColor(st.color);
        const opacity = c.alpha < 1 ? ` stop-opacity="${n3(c.alpha)}"` : "";
        return `<stop offset="${n3(st.offset)}" stop-color="${esc(c.color)}"${opacity}/>`;
      })
      .join("");
    const c = p.coords.map(n3);
    const geo = p.kind === "linear" ? `x1="${c[0]}" y1="${c[1]}" x2="${c[2]}" y2="${c[3]}"` : `fx="${c[0]}" fy="${c[1]}" fr="${c[2]}" cx="${c[3]}" cy="${c[4]}" r="${c[5]}"`;
    const tag = p.kind === "linear" ? "linearGradient" : "radialGradient";
    this.defs.push(`<${tag} id="${id}" gradientUnits="userSpaceOnUse" gradientTransform="${matrix(m)}" ${geo}>${stops}</${tag}>`);
    return { value: `url(#${id})`, opacity: alpha };
  }

  private shadow(): string {
    const s = this.s;
    const c = parseColor(s.shadowColor);
    if (c.alpha <= 0 || (!s.shadowBlur && !s.shadowOffsetX && !s.shadowOffsetY)) return "";
    const key = `${c.color}|${c.alpha}|${s.shadowBlur}|${s.shadowOffsetX}|${s.shadowOffsetY}`;
    let id = this.filters.get(key);
    if (!id) {
      id = this.id("f");
      this.filters.set(key, id);
      this.defs.push(
        `<filter id="${id}" x="-50%" y="-50%" width="200%" height="200%"><feDropShadow dx="${n3(s.shadowOffsetX)}" dy="${n3(s.shadowOffsetY)}" stdDeviation="${n3(s.shadowBlur / 2)}" flood-color="${esc(c.color)}" flood-opacity="${n3(c.alpha)}"/></filter>`,
      );
    }
    return ` filter="url(#${id})"`;
  }

  private push(svg: string) {
    this.elements.push({ clip: this.s.clip, svg });
  }

  /** The path to paint: the current one in output coordinates, or a Path2D under the current transform. */
  private shape(path: Path2D | undefined): { d: string; transform: string; k: number } | null {
    if (path) {
      const d = pathData(path);
      if (!d) return null;
      return { d, transform: ` transform="${matrix(this.s.m)}"`, k: 1 };
    }
    if (!this.path.length) return null;
    return { d: this.path.join(""), transform: "", k: scaleOf(this.s.m) };
  }

  private fillShape(path: Path2D | undefined, rule: CanvasFillRule | undefined) {
    const sh = this.shape(path);
    if (!sh) return;
    const p = this.paint(this.s.fillStyle, this.s.globalAlpha, path ? ID : this.s.m);
    if (p.opacity <= 0) return;
    const op = p.opacity < 1 ? ` fill-opacity="${n3(p.opacity)}"` : "";
    const fr = rule === "evenodd" ? ` fill-rule="evenodd"` : "";
    this.push(`<path d="${sh.d}"${sh.transform} fill="${esc(p.value)}"${op}${fr}${this.shadow()}/>`);
  }

  private strokeShape(path: Path2D | undefined) {
    const sh = this.shape(path);
    if (!sh) return;
    const p = this.paint(this.s.strokeStyle, this.s.globalAlpha, path ? ID : this.s.m);
    if (p.opacity <= 0) return;
    const s = this.s;
    const attrs = [`fill="none"`, `stroke="${esc(p.value)}"`, `stroke-width="${n3(s.lineWidth * sh.k)}"`];
    if (p.opacity < 1) attrs.push(`stroke-opacity="${n3(p.opacity)}"`);
    if (s.lineCap !== "butt") attrs.push(`stroke-linecap="${s.lineCap}"`);
    if (s.lineJoin !== "miter") attrs.push(`stroke-linejoin="${s.lineJoin}"`);
    else if (s.miterLimit !== 4) attrs.push(`stroke-miterlimit="${n3(s.miterLimit)}"`);
    if (s.dash.length) {
      attrs.push(`stroke-dasharray="${s.dash.map((v) => n3(v * sh.k)).join(" ")}"`);
      if (s.lineDashOffset) attrs.push(`stroke-dashoffset="${n3(s.lineDashOffset * sh.k)}"`);
    }
    this.push(`<path d="${sh.d}"${sh.transform} ${attrs.join(" ")}${this.shadow()}/>`);
  }

  fill(a?: Path2D | CanvasFillRule, b?: CanvasFillRule) {
    if (typeof a === "object") this.fillShape(a, b);
    else this.fillShape(undefined, a);
  }

  stroke(path?: Path2D) {
    this.strokeShape(path);
  }

  clip(a?: Path2D | CanvasFillRule, b?: CanvasFillRule) {
    const path = typeof a === "object" ? a : undefined;
    const rule = typeof a === "object" ? b : a;
    const sh = this.shape(path);
    if (!sh) return;
    const id = this.id("c");
    const outer = this.s.clip ? ` clip-path="url(#${this.s.clip})"` : "";
    const fr = rule === "evenodd" ? ` clip-rule="evenodd"` : "";
    this.defs.push(`<clipPath id="${id}"${outer}><path d="${sh.d}"${sh.transform}${fr}/></clipPath>`);
    this.s.clip = id;
  }

  fillRect(x: number, y: number, w: number, h: number) {
    const saved = { path: this.path, start: this.start, current: this.current };
    this.beginPath();
    this.rect(x, y, w, h);
    this.fillShape(undefined, undefined);
    Object.assign(this, saved);
  }

  strokeRect(x: number, y: number, w: number, h: number) {
    const saved = { path: this.path, start: this.start, current: this.current };
    this.beginPath();
    this.rect(x, y, w, h);
    this.strokeShape(undefined);
    Object.assign(this, saved);
  }

  clearRect() {
    // An SVG has no pixels to clear: what is drawn stays drawn.
  }

  createLinearGradient(x0: number, y0: number, x1: number, y1: number): CanvasGradient {
    return new Gradient("linear", [x0, y0, x1, y1]) as unknown as CanvasGradient;
  }

  createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): CanvasGradient {
    return new Gradient("radial", [x0, y0, r0, x1, y1, r1]) as unknown as CanvasGradient;
  }

  // text

  measureText(text: string): TextMetrics {
    return this.text.measure(this.s.font, text);
  }

  private drawText(text: string, x: number, y: number, mode: "fill" | "stroke") {
    if (!text) return;
    const s = this.s;
    const f = parseFont(s.font);
    const family = this.family(f.family);
    this.useFont(s.font, text);
    const p = this.paint(mode === "fill" ? s.fillStyle : s.strokeStyle, s.globalAlpha, s.m);
    if (p.opacity <= 0) return;
    const anchor = textAnchor(s.textAlign);
    const yb = y + this.text.shift(s.font, s.textBaseline);
    const m = s.m;
    const plain = m[1] === 0 && m[2] === 0 && m[0] > 0 && Math.abs(m[0] - m[3]) < 1e-9;
    const [px, py] = plain ? apply(m, x, yb) : [x, yb];
    const size = plain ? f.size * m[0] : f.size;
    const attrs = [`x="${n3(px)}"`, `y="${n3(py)}"`, `font-family="${esc(family)}"`, `font-size="${n3(size)}"`];
    if (f.weight !== "400") attrs.push(`font-weight="${f.weight}"`);
    if (f.style !== "normal") attrs.push(`font-style="${f.style}"`);
    if (anchor !== "start") attrs.push(`text-anchor="${anchor}"`);
    if (!plain) attrs.push(`transform="${matrix(m)}"`);
    attrs.push(...this.textPaint(mode, p, plain ? m[0] : 1));
    this.push(`<text ${attrs.join(" ")} xml:space="preserve"${this.shadow()}>${esc(text)}</text>`);
  }

  private useFont(font: string, text: string) {
    const used = this.fonts.get(font) ?? new Set<string>();
    this.fonts.set(font, used);
    for (const ch of text) used.add(ch);
  }

  private textPaint(mode: "fill" | "stroke", p: { value: string; opacity: number }, scale: number): string[] {
    if (mode === "fill") return [`fill="${esc(p.value)}"`, ...(p.opacity < 1 ? [`fill-opacity="${n3(p.opacity)}"`] : [])];
    const s = this.s;
    const stroke = `fill="none" stroke="${esc(p.value)}" stroke-width="${n3(s.lineWidth * scale)}" stroke-linejoin="${s.lineJoin}"`;
    return [stroke, ...(p.opacity < 1 ? [`stroke-opacity="${n3(p.opacity)}"`] : [])];
  }

  fillText(text: string, x: number, y: number) {
    this.drawText(text, x, y, "fill");
  }

  strokeText(text: string, x: number, y: number) {
    this.drawText(text, x, y, "stroke");
  }

  // images

  private imageOf(source: Image): SvgImage {
    let img = this.images.get(source);
    if (!img) {
      const [w, h] = sizeOf(source);
      img = { id: this.id("i"), source, w, h };
      this.images.set(source, img);
    }
    return img;
  }

  drawImage(source: Image, ...a: number[]) {
    const img = this.imageOf(source);
    let [sx, sy, sw, sh] = [0, 0, img.w, img.h];
    let [dx, dy, dw, dh] = [0, 0, img.w, img.h];
    if (a.length === 2) [dx, dy] = a;
    else if (a.length === 4) [dx, dy, dw, dh] = a;
    else if (a.length === 8) [sx, sy, sw, sh, dx, dy, dw, dh] = a;
    if (!sw || !sh || !dw || !dh) return;
    const m = mul(this.s.m, [dw / sw, 0, 0, dh / sh, dx, dy]);
    const op = this.s.globalAlpha < 1 ? ` opacity="${n3(this.s.globalAlpha)}"` : "";
    const use = `<use xlink:href="#${img.id}"/>`;
    const whole = sx === 0 && sy === 0 && sw === img.w && sh === img.h;
    const body = whole ? use : `<svg width="${n3(sw)}" height="${n3(sh)}" viewBox="${n3(sx)} ${n3(sy)} ${n3(sw)} ${n3(sh)}" preserveAspectRatio="none">${use}</svg>`;
    this.push(`<g transform="${matrix(m)}"${op}>${body}</g>`);
  }

  /** The images drawn, so the caller can turn each into a data URL. */
  imageList(): SvgImage[] {
    return [...this.images.values()];
  }

  /** The SVG document; `hrefs` holds a data URL per image id and `style` the CSS to embed (fonts). */
  document(hrefs: Map<string, string>, style = ""): string {
    const { width, height } = this.canvas;
    const imgs = this.imageList().map((i) => `<image id="${i.id}" width="${n3(i.w)}" height="${n3(i.h)}" preserveAspectRatio="none" xlink:href="${esc(hrefs.get(i.id) ?? "")}"/>`);
    const out: string[] = [];
    let open: string | null = null;
    for (const e of this.elements) {
      if (e.clip !== open) {
        if (open) out.push("</g>");
        if (e.clip) out.push(`<g clip-path="url(#${e.clip})">`);
        open = e.clip;
      }
      out.push(e.svg);
    }
    if (open) out.push("</g>");
    const css = style ? `<style>${style}</style>` : "";
    return (
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${n3(width)}" height="${n3(height)}" viewBox="0 0 ${n3(width)} ${n3(height)}">` +
      `<defs>${css}${[...imgs, ...this.defs].join("")}</defs>${out.join("")}</svg>`
    );
  }
}

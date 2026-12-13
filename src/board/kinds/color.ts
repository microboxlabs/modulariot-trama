import { interpolateRgb, interpolateRgbBasis } from "d3-interpolate";
import { z } from "zod";
import { THEME } from "../../theme";

const night = () => typeof document !== "undefined" && document.documentElement.dataset.theme === "night";

/** Series colours for the day and the night theme, and the slots two-colour scales run between (cool, warm). */
export interface Palette {
  id: string;
  label: string;
  day: readonly string[];
  night: readonly string[];
  ends: readonly [number, number];
}

// Each palette passed the dataviz palette checks on the card surfaces (#ffffff, #1f2937) in both themes: lightness
// band, chroma, adjacent CVD ΔE ≥ 8.7 and normal-vision ΔE ≥ 15. Its colours are OKLCH hues at one chroma, with a
// lightness step where two hues are close. Amber stays the accent for new, now and selected; it is not a series colour.
export const PALETTES: readonly Palette[] = [
  { id: "trama", label: "Trama", day: ["#4b79b4", "#ab6048", "#008c80", "#996f22", "#9d5e90"], night: ["#6b9bd8", "#d08168", "#30ada9", "#bc9047", "#c07fb2"], ends: [0, 1] },
  { id: "mar", label: "Mar", day: ["#4683c5", "#a97416", "#564a96", "#28c2be", "#8e3a25"], night: ["#4683c5", "#a97416", "#6156a3", "#02b5b2", "#9b4630"], ends: [0, 4] },
  { id: "tierra", label: "Tierra", day: ["#b25a44", "#2d7db9", "#987004", "#af5674", "#767f19"], night: ["#d77b64", "#519fdd", "#bc9133", "#d47795", "#96a142"], ends: [1, 0] },
  { id: "bosque", label: "Bosque", day: ["#18692e", "#03a9b6", "#a1790c", "#7b3c79", "#b76935"], night: ["#277539", "#08a2af", "#a1790c", "#874785", "#b76935"], ends: [1, 4] },
  { id: "atardecer", label: "Atardecer", day: ["#b55651", "#7d66b9", "#a06b04", "#af557b", "#0081b4"], night: ["#db7771", "#9e88dd", "#c58c30", "#d4769c", "#36a4da"], ends: [4, 0] },
  { id: "viva", label: "Viva", day: ["#3077cd", "#bd5223", "#a552a3", "#835a01", "#0da197"], night: ["#438ae1", "#d26538", "#b864b6", "#996a03", "#02b6ab"], ends: [0, 1] },
];

const BY_ID = new Map(PALETTES.map((p) => [p.id, p]));

/** The id of a palette, or null for the one the level above gives. */
export const paletteSchema = z.string().refine((id) => BY_ID.has(id)).nullable();

/** The first of `ids` that names a palette, from the most specific level (view, board, project); else the app's. */
export const paletteOf = (...ids: (string | null | undefined)[]): Palette => [...ids, project].flatMap((id) => BY_ID.get(id ?? "") ?? [])[0] ?? PALETTES[0];

let project: string | null = null;

/** The palette of the open project, for the boards and views that name none. */
export function setProjectPalette(id: string | null) {
  project = id;
}

let current = PALETTES[0];

/** Runs `fn` with the colours of `palette`: a kind's update, draw and tooltip read them. */
export function withPalette<T>(palette: Palette, fn: () => T): T {
  const before = current;
  current = palette;
  try {
    return fn();
  } finally {
    current = before;
  }
}

const OTHER_DAY = "#98a2ad";
const OTHER_NIGHT = "#6b7280";

export const CATEGORY_SLOTS = 5;
export const OTHERS = "Otros";

const series = (p: Palette) => (night() ? p.night : p.day);

/** Categorical colour of slot `i`; slots past the palette are grey ("Otros"). */
export function categorical(i: number): string {
  if (i < 0 || i >= CATEGORY_SLOTS) return night() ? OTHER_NIGHT : OTHER_DAY;
  return series(current)[i];
}

/** The colour of the low (cool) or the high (warm) side of a two-colour scale. */
export const sideColor = (side: "lo" | "hi") => series(current)[current.ends[side === "lo" ? 0 : 1]];

/** Slots given to keys in the order they first appear, so a colour follows its entity across readings and re-sorts. */
export class KeyColors {
  private readonly slots = new Map<string, number>();
  /** Keys of the latest reading; null until `keep` is called, and then every slot stays taken. */
  private live: Set<string> | null = null;
  /** The keys in order when their colours run from the cool end to the warm one. */
  private order: string[] | null = null;

  /**
   * The keys of a reading: new ones get a slot, the others give theirs up to later keys.
   * A key that left keeps its colour until a new key takes its slot.
   */
  keep(keys: Iterable<string>, ordinal = false): void {
    this.live = new Set(keys);
    this.order = ordinal ? [...this.live] : null;
    for (const k of this.live) this.slot(k);
  }

  slot(key: string): number {
    let s = this.slots.get(key);
    if (s === undefined) {
      s = key === OTHERS ? CATEGORY_SLOTS : this.free();
      this.slots.set(key, s);
    }
    return s;
  }

  /** The lowest slot no live key has; a key that left and still had it loses it. */
  private free(): number {
    const taken = new Set<number>();
    for (const [k, s] of this.slots) if (this.live?.has(k) ?? true) taken.add(s);
    let i = 0;
    while (taken.has(i)) i++;
    for (const [k, s] of this.slots) if (s === i) this.slots.delete(k);
    return i;
  }

  color(key: string): string {
    const i = this.order?.indexOf(key) ?? -1;
    if (i < 0 || !this.order || this.order.length < 2) return categorical(this.slot(key));
    const t = (2 * i) / (this.order.length - 1) - 1;
    return diverging(Math.sign(t) * (0.3 + 0.7 * Math.abs(t)));
  }
}

type Ramp = (t: number) => string;
const ramps = new Map<string, Ramp>();

/** A scale built once for the current palette and theme. */
function ramp(name: string, build: (base: string, dark: boolean) => Ramp): Ramp {
  const id = `${name}|${current.id}|${night()}`;
  let r = ramps.get(id);
  if (!r) {
    r = build(sideColor(name === "hi" ? "hi" : "lo"), night());
    ramps.set(id, r);
  }
  return r;
}

const oneHue = (base: string, dark: boolean): Ramp =>
  dark
    ? interpolateRgbBasis(["#283244", interpolateRgb("#283244", base)(0.5), interpolateRgb(base, "#f3f4f6")(0.35), "#f3f4f6"])
    : interpolateRgbBasis(["#edf1f5", interpolateRgb("#edf1f5", base)(0.5), base, interpolateRgb(base, "#0b1524")(0.72)]);

const fromGrey = (base: string, dark: boolean): Ramp => interpolateRgb(dark ? "#374151" : "#e7e9ec", base);

/** One-hue ramp in the palette's cool colour: 0 recedes toward the card, 1 is the strongest. */
export function sequential(t: number): string {
  return ramp("seq", oneHue)(t < 0 ? 0 : Math.min(1, t));
}

/** The palette's cool colour below the midpoint, its warm one above, grey at it; `t` in [-1, 1]. */
export function diverging(t: number): string {
  const k = Math.max(-1, Math.min(1, t));
  return k < 0 ? ramp("lo", fromGrey)(-k) : ramp("hi", fromGrey)(k);
}

export const STATES = ["ok", "aviso", "critico", "inactivo"] as const;
export type State = (typeof STATES)[number];

export const STATE_LABEL: Record<State, string> = { ok: "Normal", aviso: "Aviso", critico: "Crítico", inactivo: "Sin señal" };

/** Order to draw and list states in: grey first, then normal, aviso and crítico on top. */
export const SEVERITY: Record<State, number> = { inactivo: 0, ok: 1, aviso: 2, critico: 3 };

// States differ in lightness as well as hue (ok and crítico stay apart for deuteranopes);
// every legend and tooltip also names the state.
const STATES_DAY: Record<State, string> = { ok: "#3a8a58", aviso: "#c48a14", critico: "#a8322f", inactivo: "#a3aab3" };
const STATES_NIGHT: Record<State, string> = { ok: "#6fc08c", aviso: "#e6b04a", critico: "#cf3a47", inactivo: "#6b7280" };

/** State colour, or faint ink without a state; always shown with the state's name in legends and tooltips. */
export function stateColor(s: State | null): string {
  if (!s) return THEME.faint;
  return (night() ? STATES_NIGHT : STATES_DAY)[s];
}

/** Value ranges that give a state; the first that matches wins, `min` inclusive and `max` exclusive. */
export const rulesSchema = z
  .array(
    z.strictObject({
      min: z.number().nullable().default(null),
      max: z.number().nullable().default(null),
      state: z.enum(STATES),
      label: z.string().trim().min(1).max(40).optional(),
    }),
  )
  .max(6)
  .default([]);

export type Rule = z.output<typeof rulesSchema>[number];

/** The first rule whose range holds `v`. */
export function ruleOf(v: number | null, rules: readonly Rule[]): Rule | null {
  if (v === null) return null;
  return rules.find((r) => (r.min === null || v >= r.min) && (r.max === null || v < r.max)) ?? null;
}

export function stateOfValue(v: number | null, rules: readonly Rule[]): State | null {
  return ruleOf(v, rules)?.state ?? null;
}

const WORDS: [RegExp, State][] = [
  [/^(crit|cr[ií]tico|critical|error|falla|alarma|alarm|ca[ií]do|down|sin se[ñn]al|offline)/i, "critico"],
  [/^(aviso|alerta|warn|warning|atenci[oó]n|degradado|lento|demorado|detenido)/i, "aviso"],
  [/^(ok|normal|bien|activo|en ruta|online|up|sano|healthy|operativo)/i, "ok"],
];

/** Values of a state column and the state each one gives, before the words `stateOfText` knows. */
export const stateMapSchema = z
  .array(z.strictObject({ value: z.string().trim().min(1).max(80), state: z.enum(STATES) }))
  .max(16)
  .default([]);

export type StateMap = z.output<typeof stateMapSchema>;

const fold = (s: string) => s.trim().toLocaleLowerCase("es").normalize("NFD").replace(/\p{M}/gu, "");

/**
 * The state a text cell names: an entry of `map` equal to it (ignoring case and accents), else the words
 * it starts with, such as "crítico", "warning" or "ok"; null when it names none.
 */
export function stateOfText(v: unknown, map: StateMap = []): State | null {
  if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") return null;
  const s = String(v).trim();
  if (map.length) {
    const f = fold(s);
    const hit = map.find((e) => fold(e.value) === f);
    if (hit) return hit.state;
  }
  if (typeof v !== "string") return null;
  for (const [re, state] of WORDS) if (re.test(s)) return state;
  return null;
}

const blends = new Map<string, string>();

/** An opaque mix `k` of the way from `a` to `b`, in steps of 1/50. */
export function blend(a: string, b: string, k: number): string {
  const q = Math.round(Math.max(0, Math.min(1, k)) * 50);
  const key = `${a}|${b}|${q}`;
  let c = blends.get(key);
  if (!c) {
    if (blends.size > 4000) blends.clear();
    c = interpolateRgb(a, b)(q / 50);
    blends.set(key, c);
  }
  return c;
}

/** "rgb(…)"/"#rrggbb" with an alpha, for fills over the card. */
const rgbCache = new Map<string, string>();

export function withAlpha(color: string, a: number): string {
  let rgb = rgbCache.get(color);
  if (!rgb) {
    const css = interpolateRgb(color, color)(0);
    rgb = css.slice(css.indexOf("(") + 1, css.indexOf(")"));
    if (rgbCache.size > 256) rgbCache.clear();
    rgbCache.set(color, rgb);
  }
  return `rgba(${rgb}, ${Math.round(a * 1000) / 1000})`;
}

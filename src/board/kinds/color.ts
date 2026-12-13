import { interpolateRgb, interpolateRgbBasis } from "d3-interpolate";
import { z } from "zod";
import { THEME } from "../../theme";

const night = () => typeof document !== "undefined" && document.documentElement.dataset.theme === "night";

// Slate blue, terracotta, teal, ochre, plum at one lightness per theme (OKLCH L 0.57 day, 0.68 night,
// C ≈ 0.105). Checked with the dataviz palette checks on the card surfaces (#ffffff, #1f2937):
// lightness band, chroma, adjacent CVD ΔE ≥ 10.0 and normal-vision ΔE ≥ 16.4 in both themes.
// Amber stays the accent for new, now and selected; it is not a series colour.
const CATEGORICAL_DAY = ["#4b79b4", "#ab6048", "#008c80", "#996f22", "#9d5e90"];
const CATEGORICAL_NIGHT = ["#6b9bd8", "#d08168", "#30ada9", "#bc9047", "#c07fb2"];
const OTHER_DAY = "#98a2ad";
const OTHER_NIGHT = "#6b7280";

export const CATEGORY_SLOTS = CATEGORICAL_DAY.length;
export const OTHERS = "Otros";

/** Categorical colour of slot `i`; slots past the palette are grey ("Otros"). */
export function categorical(i: number): string {
  if (i < 0 || i >= CATEGORY_SLOTS) return night() ? OTHER_NIGHT : OTHER_DAY;
  return (night() ? CATEGORICAL_NIGHT : CATEGORICAL_DAY)[i];
}

/** Slots given to keys in the order they first appear, so a colour follows its entity across readings and re-sorts. */
export class KeyColors {
  private readonly slots = new Map<string, number>();
  /** Keys of the latest reading; null until `keep` is called, and then every slot stays taken. */
  private live: Set<string> | null = null;

  /**
   * The keys of a reading: new ones get a slot, the others give theirs up to later keys.
   * A key that left keeps its colour until a new key takes its slot.
   */
  keep(keys: Iterable<string>): void {
    this.live = new Set(keys);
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
    return categorical(this.slot(key));
  }
}

const SEQ_DAY = ["#edf1f5", "#a7b9cf", "#4b79b4", "#13273d"];
const SEQ_NIGHT = ["#283244", "#3f5f8a", "#8fb2dc", "#f3f4f6"];
const seqDay = interpolateRgbBasis(SEQ_DAY);
const seqNight = interpolateRgbBasis(SEQ_NIGHT);

/** One-hue ramp in the brand blue: 0 recedes toward the card, 1 is the strongest. */
export function sequential(t: number): string {
  const k = t < 0 ? 0 : Math.min(1, t);
  return night() ? seqNight(k) : seqDay(k);
}

const divDay = { lo: interpolateRgb("#e7e9ec", "#4b79b4"), hi: interpolateRgb("#e7e9ec", "#ab6048") };
const divNight = { lo: interpolateRgb("#374151", "#6b9bd8"), hi: interpolateRgb("#374151", "#d08168") };

/** Blue below the midpoint, brick above it, grey at it; `t` in [-1, 1]. */
export function diverging(t: number): string {
  const d = night() ? divNight : divDay;
  const k = Math.max(-1, Math.min(1, t));
  return k < 0 ? d.lo(-k) : d.hi(k);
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

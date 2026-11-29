import { interpolateRgb, interpolateRgbBasis } from "d3-interpolate";
import { z } from "zod";
import { THEME } from "../../theme";

const night = () => typeof document !== "undefined" && document.documentElement.dataset.theme === "night";

// Validated with the dataviz palette checks on the card surfaces (#ffffff, #13233a):
// lightness band, chroma, adjacent CVD ΔE ≥ 9.6 and normal-vision ΔE ≥ 17.6 in both themes.
const CATEGORICAL_DAY = ["#2f6db5", "#cc4f7a", "#7a5fd0", "#0a8f80", "#b5532e"];
const CATEGORICAL_NIGHT = ["#5b9be0", "#e0668f", "#9a86ec", "#1fb5a3", "#d06d45"];
const OTHER_DAY = "#8e98a4";
const OTHER_NIGHT = "#6f8199";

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

  slot(key: string): number {
    let s = this.slots.get(key);
    if (s === undefined) {
      s = key === OTHERS ? CATEGORY_SLOTS : this.slots.size;
      this.slots.set(key, s);
    }
    return s;
  }

  color(key: string): string {
    return categorical(this.slot(key));
  }
}

const SEQ_DAY = ["#e7eef6", "#7fa8d6", "#2f6db5", "#13273d"];
const SEQ_NIGHT = ["#1b3150", "#2f6db5", "#7fb4ea", "#e8eff7"];
const seqDay = interpolateRgbBasis(SEQ_DAY);
const seqNight = interpolateRgbBasis(SEQ_NIGHT);

/** One-hue ramp in the brand blue: 0 recedes toward the card, 1 is the strongest. */
export function sequential(t: number): string {
  const k = t < 0 ? 0 : Math.min(1, t);
  return night() ? seqNight(k) : seqDay(k);
}

const divDay = { lo: interpolateRgb("#e6e8eb", "#2f6db5"), hi: interpolateRgb("#e6e8eb", "#b5532e") };
const divNight = { lo: interpolateRgb("#2a3a50", "#5b9be0"), hi: interpolateRgb("#2a3a50", "#d06d45") };

/** Blue below the midpoint, brick above it, grey at it; `t` in [-1, 1]. */
export function diverging(t: number): string {
  const d = night() ? divNight : divDay;
  const k = Math.max(-1, Math.min(1, t));
  return k < 0 ? d.lo(-k) : d.hi(k);
}

export type State = "ok" | "aviso" | "critico";

export const STATE_LABEL: Record<State, string> = { ok: "Normal", aviso: "Aviso", critico: "Crítico" };

export function stateColor(s: State | null): string {
  if (s === "critico") return THEME.danger;
  if (s === "aviso") return THEME.accent;
  if (s === "ok") return THEME.ok;
  return THEME.faint;
}

/** Value ranges that give a state; the first that matches wins, `min` inclusive and `max` exclusive. */
export const rulesSchema = z
  .array(
    z.strictObject({
      min: z.number().nullable().default(null),
      max: z.number().nullable().default(null),
      state: z.enum(["ok", "aviso", "critico"]),
    }),
  )
  .max(6)
  .default([]);

export type Rule = z.output<typeof rulesSchema>[number];

export function stateOfValue(v: number | null, rules: readonly Rule[]): State | null {
  if (v === null) return null;
  for (const r of rules) {
    if ((r.min === null || v >= r.min) && (r.max === null || v < r.max)) return r.state;
  }
  return null;
}

const WORDS: [RegExp, State][] = [
  [/^(crit|cr[ií]tico|critical|error|falla|alarma|alarm|ca[ií]do|down|sin se[ñn]al|offline)/i, "critico"],
  [/^(aviso|alerta|warn|warning|atenci[oó]n|degradado|lento|demorado|detenido)/i, "aviso"],
  [/^(ok|normal|bien|activo|en ruta|online|up|sano|healthy|operativo)/i, "ok"],
];

/** The state a text cell names, such as "crítico", "warning" or "ok"; null when it names none. */
export function stateOfText(v: unknown): State | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  for (const [re, state] of WORDS) if (re.test(s)) return state;
  return null;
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

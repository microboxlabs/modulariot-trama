import { FONT } from "../../theme";

export const BACKGROUNDS = ["default", "gray", "blue", "green", "yellow", "rose", "purple"] as const;
export const FONTS = ["sans", "serif", "mono"] as const;
export const SIZES = ["small", "normal", "large", "xlarge"] as const;
export const ALIGNS = ["left", "center", "right"] as const;
/** Inline text colours and highlights: `[text]{.red}`, `[text]{.bg-yellow}`. */
export const COLORS = ["gray", "red", "yellow", "green", "blue", "purple"] as const;

export type Background = (typeof BACKGROUNDS)[number];
export type FontName = (typeof FONTS)[number];
export type SizeName = (typeof SIZES)[number];
export type Align = (typeof ALIGNS)[number];
export type Color = (typeof COLORS)[number];

export interface NoteStyle {
  background: Background;
  font: FontName;
  size: SizeName;
  align: Align;
}

export const STYLE_FIELDS = ["background", "font", "size", "align"] as const;
export const STYLE_VALUES: Record<(typeof STYLE_FIELDS)[number], readonly string[]> = {
  background: BACKGROUNDS,
  font: FONTS,
  size: SIZES,
  align: ALIGNS,
};

export const DEFAULT_STYLE: NoteStyle = { background: "default", font: "sans", size: "normal", align: "left" };

const pick = <T extends string>(list: readonly T[], v: unknown, fallback: T): T => (list.includes(v as T) ? (v as T) : fallback);

/** The style of a note spec; unknown or missing values fall back to the defaults. */
export function noteStyle(spec: Record<string, unknown>): NoteStyle {
  return {
    background: pick(BACKGROUNDS, spec.background, DEFAULT_STYLE.background),
    font: pick(FONTS, spec.font, DEFAULT_STYLE.font),
    size: pick(SIZES, spec.size, DEFAULT_STYLE.size),
    align: pick(ALIGNS, spec.align, DEFAULT_STYLE.align),
  };
}

export const isColor = (v: string): v is Color => (COLORS as readonly string[]).includes(v);

export const FAMILY: Record<FontName, string> = {
  sans: FONT,
  serif: '"Iowan Old Style", Charter, "Source Serif Pro", Georgia, serif',
  mono: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
};

export const MONO = FAMILY.mono;

/** Base font size and line height in world units. */
export const METRICS: Record<SizeName, { px: number; line: number }> = {
  small: { px: 12, line: 17 },
  normal: { px: 14, line: 20 },
  large: { px: 17, line: 24 },
  xlarge: { px: 21, line: 29 },
};

type Mode = "day" | "night";

const CARD_BG: Record<Mode, Record<Exclude<Background, "default">, string>> = {
  day: { gray: "#f1f1ef", blue: "#e8f0fa", green: "#e7f3ea", yellow: "#fbf5d6", rose: "#fbe9eb", purple: "#efebfa" },
  night: { gray: "#2a3341", blue: "#1f3047", green: "#1f3a31", yellow: "#3a3826", rose: "#3d2a33", purple: "#2f2b47" },
};

const INK: Record<Mode, Record<Color, string>> = {
  day: { gray: "#6b6b70", red: "#b42318", yellow: "#8a6a00", green: "#2f6f45", blue: "#1f5fa8", purple: "#6941c6" },
  night: { gray: "#9ca3af", red: "#ff8f80", yellow: "#e9cf6b", green: "#86d6a3", blue: "#8cbcf2", purple: "#c3b1f7" },
};

const MARK: Record<Mode, Record<Color, string>> = {
  day: { gray: "rgba(0,0,0,0.08)", red: "#fbd9d5", yellow: "#fbefb0", green: "#d3ecd9", blue: "#d6e6f8", purple: "#e4dcfa" },
  night: { gray: "rgba(243,244,246,0.14)", red: "#5c2a2a", yellow: "#5a5022", green: "#24503b", blue: "#23426a", purple: "#43386b" },
};

export const LINK_INK: Record<Mode, string> = { day: "#1f5fa8", night: "#8cbcf2" };

const modeOf = (night: boolean): Mode => (night ? "night" : "day");
export const cardFill = (bg: Background, night: boolean, card: string) => (bg === "default" ? card : CARD_BG[modeOf(night)][bg]);
export const inkOf = (c: Color, night: boolean) => INK[modeOf(night)][c];
export const markOf = (c: Color, night: boolean) => MARK[modeOf(night)][c];

/** Spanish names for the pickers. */
export const LABELS = {
  background: { default: "Sin fondo", gray: "Gris", blue: "Azul", green: "Verde", yellow: "Amarillo", rose: "Rosa", purple: "Violeta" },
  font: { sans: "Sans", serif: "Serif", mono: "Mono" },
  size: { small: "Pequeño", normal: "Normal", large: "Grande", xlarge: "Muy grande" },
  align: { left: "Izquierda", center: "Centro", right: "Derecha" },
  color: { gray: "Gris", red: "Rojo", yellow: "Amarillo", green: "Verde", blue: "Azul", purple: "Violeta" },
} as const;

/** CSS custom properties for the DOM editor, so it matches the canvas. */
export function cssVars(style: NoteStyle, night: boolean): Record<string, string> {
  const m = METRICS[style.size];
  const out: Record<string, string> = {
    "--note-font": FAMILY[style.font],
    "--note-px": `${m.px}px`,
    "--note-line": `${m.line}px`,
    "--note-align": style.align,
    "--note-link": LINK_INK[night ? "night" : "day"],
  };
  for (const c of COLORS) {
    out[`--ink-${c}`] = inkOf(c, night);
    out[`--mark-${c}`] = markOf(c, night);
  }
  return out;
}

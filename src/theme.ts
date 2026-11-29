// Day brandInk and accent are the Lynx brand ink and amber from modulariot turbo-repo
// apps/app/src/app/globals.css (--brand-ink-light, --brand-amber-light); night uses the
// brand's night ink #E8EFF7 and night amber #F5AE55 on the Tailwind gray scale (gray-900 page, gray-800 card).
const DAY = {
  ink: "#141414",
  muted: "#6b6b70",
  faint: "#8e8e93",
  line: "rgba(0, 0, 0, 0.07)",
  lineStrong: "rgba(0, 0, 0, 0.12)",
  hover: "rgba(0, 0, 0, 0.04)",
  active: "rgba(0, 0, 0, 0.065)",
  panel: "#f7f7f6",
  canvas: "#fcfcfb",
  dot: "#dededa",
  card: "#ffffff",
  tile: "#ffffff",
  brandInk: "#13273d",
  accent: "#e08a28",
  accentRing: "rgba(224, 138, 40, 0.35)",
  accentText: "#a35f12",
  onAccent: "#13273d",
  ok: "#3f8f5a",
  okText: "#2f6f45",
  danger: "#b42318",
  inverse: "#141414",
  onInverse: "#ffffff",
  scrim: "rgba(20, 20, 20, 0.16)",
  shadow: "rgba(0, 0, 0, 0.08)",
  shadowSoft: "rgba(0, 0, 0, 0.04)",
  veil: "rgba(252, 252, 251, 0.97)",
  veilEdge: "rgba(252, 252, 251, 0.82)",
  glint: "rgba(255, 255, 255, 0.85)",
  markInk: "#13273d",
  markTile: "#f5f5f2",
  /** Canvas strokes and shadows: "r, g, b" so the renderer can vary the alpha. */
  strokeRgb: "0, 0, 0",
  shadowRgb: "0, 0, 0",
  /** Multiplier for canvas shadow alpha; shadows need more weight on a dark canvas. */
  shadowK: "1",
  edgeRgb: "19, 39, 61",
  noteInk: "#141414",
};

export type Palette = typeof DAY;

const NIGHT: Palette = {
  ink: "#f3f4f6",
  muted: "#9ca3af",
  faint: "#8a919c",
  line: "rgba(243, 244, 246, 0.08)",
  lineStrong: "rgba(243, 244, 246, 0.15)",
  hover: "rgba(243, 244, 246, 0.05)",
  active: "rgba(243, 244, 246, 0.09)",
  panel: "#161d2a",
  canvas: "#111827",
  dot: "#283040",
  card: "#1f2937",
  tile: "#273142",
  brandInk: "#e8eff7",
  accent: "#f5ae55",
  accentRing: "rgba(245, 174, 85, 0.4)",
  accentText: "#f5ae55",
  onAccent: "#111827",
  ok: "#57b97c",
  okText: "#86d6a3",
  danger: "#ff8f80",
  inverse: "#f3f4f6",
  onInverse: "#111827",
  scrim: "rgba(0, 0, 0, 0.5)",
  shadow: "rgba(0, 0, 0, 0.4)",
  shadowSoft: "rgba(0, 0, 0, 0.25)",
  veil: "rgba(17, 24, 39, 0.96)",
  veilEdge: "rgba(17, 24, 39, 0.8)",
  glint: "rgba(255, 255, 255, 0.16)",
  markInk: "#e8eff7",
  markTile: "#1f2937",
  strokeRgb: "243, 244, 246",
  shadowRgb: "0, 0, 0",
  shadowK: "5",
  edgeRgb: "243, 244, 246",
  noteInk: "#f3f4f6",
};

export const PALETTES = { day: DAY, night: NIGHT };
export type Appearance = "system" | "day" | "night";

/** The active palette. Mutated in place by applyTheme, so the canvas always reads current values. */
export const THEME: Palette = { ...DAY };

export const FONT =
  'Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

export const THEME_EVENT = "trama:theme";

const KEY = "trama:appearance";
const dark = () => window.matchMedia("(prefers-color-scheme: dark)");

export function readAppearance(): Appearance {
  try {
    const v = localStorage.getItem(KEY);
    return v === "day" || v === "night" ? v : "system";
  } catch {
    return "system";
  }
}

export function resolve(a: Appearance): "day" | "night" {
  return a === "system" ? (dark().matches ? "night" : "day") : a;
}

export function applyTheme(root: HTMLElement, appearance: Appearance = readAppearance()) {
  const mode = resolve(appearance);
  Object.assign(THEME, PALETTES[mode]);
  for (const [name, value] of Object.entries(THEME)) root.style.setProperty(`--${name}`, value);
  root.style.setProperty("--font", FONT);
  root.style.colorScheme = mode === "night" ? "dark" : "light";
  root.dataset.theme = mode;
  window.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: mode }));
}

/** Saves the choice, applies it now and follows the system while "system" is chosen. */
export function setAppearance(root: HTMLElement, a: Appearance) {
  try {
    if (a === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, a);
  } catch {
    // a remembered appearance is a convenience
  }
  applyTheme(root, a);
}

export function followSystem(root: HTMLElement) {
  dark().addEventListener("change", () => {
    if (readAppearance() === "system") applyTheme(root, "system");
  });
}

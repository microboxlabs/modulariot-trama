import TOKENS_CSS from "./tokens.css?raw";

/** The `--trama-*` properties of one rule of tokens.css, keyed without the prefix. */
export function tokensOf(css: string, selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) return {};
  const rule = css.slice(start, css.indexOf("}", start));
  return Object.fromEntries([...rule.matchAll(/--trama-([a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
}

const D = tokensOf(TOKENS_CSS, ":root");
const N = tokensOf(TOKENS_CSS, '[data-theme="night"]');

const DAY = {
  ink: D.text,
  muted: D["text-3"],
  faint: "#8e8e93",
  line: D.border,
  lineStrong: D["border-strong"],
  hover: "rgba(19, 39, 61, 0.04)",
  active: "rgba(19, 39, 61, 0.065)",
  panel: D.panel,
  canvas: D.page,
  dot: D.dots,
  card: D.surface,
  tile: D["surface-raised"],
  brandInk: D.text,
  accent: D.accent,
  accentRing: "rgba(224, 138, 40, 0.35)",
  accentText: D["accent-text"],
  onAccent: D["on-accent"],
  ok: D.ok,
  okText: D["ok-text"],
  danger: D.danger,
  inverse: D.action,
  onInverse: D["action-text"],
  scrim: "rgba(20, 20, 20, 0.16)",
  shadow: "rgba(0, 0, 0, 0.08)",
  shadowSoft: "rgba(0, 0, 0, 0.04)",
  veil: "rgba(252, 252, 251, 0.97)",
  veilEdge: "rgba(252, 252, 251, 0.82)",
  glint: "rgba(255, 255, 255, 0.85)",
  markInk: D.text,
  markTile: D.panel,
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
  ink: N.text,
  muted: N["text-3"],
  faint: "#8a919c",
  line: N.border,
  lineStrong: N["border-strong"],
  hover: "rgba(232, 239, 247, 0.05)",
  active: "rgba(232, 239, 247, 0.09)",
  panel: N.panel,
  canvas: N.page,
  dot: N.dots,
  card: N.surface,
  tile: N["surface-raised"],
  brandInk: N.text,
  accent: N.accent,
  accentRing: "rgba(245, 174, 85, 0.4)",
  accentText: N["accent-text"],
  onAccent: N["on-accent"],
  ok: N.ok,
  okText: N["ok-text"],
  danger: N.danger,
  inverse: N.action,
  onInverse: N["action-text"],
  scrim: "rgba(0, 0, 0, 0.5)",
  shadow: "rgba(0, 0, 0, 0.4)",
  shadowSoft: "rgba(0, 0, 0, 0.25)",
  veil: "rgba(15, 29, 48, 0.96)",
  veilEdge: "rgba(15, 29, 48, 0.8)",
  glint: "rgba(255, 255, 255, 0.16)",
  markInk: N.text,
  markTile: N.surface,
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

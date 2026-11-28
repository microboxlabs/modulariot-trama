// brandInk and accent are the Lynx brand ink and amber from modulariot
// turbo-repo apps/app/src/app/globals.css (--brand-ink-light, --brand-amber-light).
export const THEME = {
  ink: "#141414",
  muted: "#76767a",
  faint: "#a6a6aa",
  line: "rgba(0, 0, 0, 0.07)",
  lineStrong: "rgba(0, 0, 0, 0.12)",
  hover: "rgba(0, 0, 0, 0.04)",
  active: "rgba(0, 0, 0, 0.065)",
  panel: "#f7f7f6",
  canvas: "#fcfcfb",
  dot: "#dededa",
  card: "#ffffff",
  brandInk: "#13273d",
  accent: "#e08a28",
  accentRing: "rgba(224, 138, 40, 0.35)",
};

export const FONT =
  'Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

export function applyTheme(root: HTMLElement) {
  for (const [name, value] of Object.entries(THEME)) root.style.setProperty(`--${name}`, value);
  root.style.setProperty("--font", FONT);
}

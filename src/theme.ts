export const THEME = {
  ink: "#141414",
  muted: "#7a7a76",
  faint: "#a8a8a3",
  line: "#deded9",
  panel: "#f3f3f1",
  canvas: "#fbfbfa",
  dot: "#d2d2cd",
  card: "#ffffff",
  accent: "#ff6a13",
};

export const FONT =
  'Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

export function applyTheme(root: HTMLElement) {
  for (const [name, value] of Object.entries(THEME)) root.style.setProperty(`--${name}`, value);
  root.style.setProperty("--font", FONT);
}

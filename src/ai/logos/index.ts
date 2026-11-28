// App marks from thesvg.org (github.com/GLINCKER/thesvg at commit
// fb8fecae6cc048ebd25a595c94e54d14316b4871, retrieved 2026-11-28), cleaned with
// design/logos/sanitize.py; originals in design/logos/thesvg/. The marks are trademarks of
// their owners, used only to identify the apps. See THIRD_PARTY_NOTICES.md.
import type { AppId } from "../apps";

const FILES = import.meta.glob<string>("./*.svg", { query: "?raw", import: "default", eager: true });

interface Choice {
  slug: string;
  /** Variant file on day and night backgrounds; in thesvg, "light" is the file for light backgrounds. */
  day: string;
  night: string;
  /** Optical size relative to the shared box, so marks of different visual weight look alike. */
  scale?: number;
  licence: string;
}

/** One row per app. Changing a mark is a one-line change here. */
export const LOGO_TABLE: Record<AppId, Choice> = {
  "claude-code": { slug: "claude-code", day: "color", night: "color", scale: 1.06, licence: "MIT" },
  "claude-desktop": { slug: "claude", day: "color", night: "color", licence: "CC0-1.0" },
  codex: { slug: "codex", day: "light", night: "dark", scale: 0.86, licence: "brand-use" },
  grok: { slug: "grok", day: "light", night: "dark", licence: "MIT" },
  copilot: { slug: "github-copilot", day: "light", night: "dark", scale: 0.88, licence: "MIT" },
  cursor: { slug: "cursor", day: "light", night: "dark", scale: 0.86, licence: "CC0-1.0" },
  gemini: { slug: "gemini", day: "default", night: "default", scale: 0.96, licence: "MIT" },
  antigravity: { slug: "google-antigravity", day: "default", night: "default", licence: "MIT" },
};

export interface Logo {
  day: string;
  night: string;
  scale: number;
  source: string;
}

function file(slug: string, variant: string): string {
  const svg = FILES[`./${slug}-${variant}.svg`];
  if (!svg) throw new Error(`Missing logo ${slug}-${variant}.svg`);
  return svg;
}

export const LOGOS = Object.fromEntries(
  Object.entries(LOGO_TABLE).map(([id, c]) => [
    id,
    {
      day: file(c.slug, c.day),
      night: file(c.slug, c.night),
      scale: c.scale ?? 1,
      source: `https://thesvg.org/icon/${c.slug} (${c.day}/${c.night}, ${c.licence})`,
    },
  ]),
) as Record<AppId, Logo>;

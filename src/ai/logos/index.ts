// App marks from thesvg.org (github.com/GLINCKER/thesvg at commit
// fb8fecae6cc048ebd25a595c94e54d14316b4871, retrieved 2026-11-28), cleaned with
// design/logos/sanitize.py; originals in design/logos/thesvg/. The marks are trademarks of
// their owners, used only to identify the apps. See THIRD_PARTY_NOTICES.md.
import type { AppId } from "../apps";

const FILES = import.meta.glob<string>("./*.svg", { query: "?raw", import: "default", eager: true });

/** The tile behind a mark: the theme's tile, or a neutral light plate for multi-colour marks. */
export type Tile = "theme" | "plate";

interface Choice {
  slug: string;
  /** Variant file on day and night backgrounds; in thesvg, "light" is the file for light backgrounds. */
  day: string;
  night: string;
  tile?: Tile;
  licence: string;
}

/** One row per app. Changing a mark is a one-line change here. */
export const LOGO_TABLE: Record<AppId, Choice> = {
  "claude-code": { slug: "claude-code", day: "color", night: "color", licence: "MIT" },
  "claude-desktop": { slug: "claude", day: "color", night: "color", licence: "CC0-1.0" },
  codex: { slug: "codex", day: "light", night: "dark", licence: "brand-use" },
  grok: { slug: "grok", day: "light", night: "dark", licence: "MIT" },
  copilot: { slug: "github-copilot", day: "light", night: "dark", licence: "MIT" },
  cursor: { slug: "cursor", day: "light", night: "dark", licence: "CC0-1.0" },
  gemini: { slug: "gemini", day: "default", night: "default", tile: "plate", licence: "MIT" },
  antigravity: { slug: "google-antigravity", day: "default", night: "default", tile: "plate", licence: "MIT" },
};

export interface Logo {
  day: string;
  night: string;
  tile: Tile;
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
      tile: c.tile ?? "theme",
      source: `https://thesvg.org/icon/${c.slug} (${c.day}/${c.night}, ${c.licence})`,
    },
  ]),
) as Record<AppId, Logo>;

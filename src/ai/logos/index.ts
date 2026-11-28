// App marks from thesvg.org (github.com/GLINCKER/thesvg at commit
// fb8fecae6cc048ebd25a595c94e54d14316b4871, retrieved 2026-11-28), cleaned with
// design/logos/sanitize.py; originals in design/logos/thesvg/. The marks are trademarks of
// their owners, used only to identify the apps. See THIRD_PARTY_NOTICES.md.
import antigravity from "./google-antigravity-default.svg?raw";
import claudeCode from "./claude-code-color.svg?raw";
import claude from "./claude-color.svg?raw";
import codexDark from "./codex-dark.svg?raw";
import codexLight from "./codex-light.svg?raw";
import copilotDark from "./github-copilot-dark.svg?raw";
import copilotLight from "./github-copilot-light.svg?raw";
import cursorDark from "./cursor-dark.svg?raw";
import cursorLight from "./cursor-light.svg?raw";
import gemini from "./gemini-default.svg?raw";
import grokDark from "./grok-dark.svg?raw";
import grokLight from "./grok-light.svg?raw";
import type { AppId } from "../apps";

export type Logo =
  /** One file in brand colours that reads on both themes' tiles. */
  | { kind: "color"; svg: string; source: string }
  /** The site's separate files for light and dark backgrounds. */
  | { kind: "themed"; day: string; night: string; source: string }
  /** Multi-colour mark kept as is on a neutral light plate in both themes. */
  | { kind: "plate"; svg: string; source: string };

const page = (slug: string, variant: string) => `https://thesvg.org/icon/${slug} (${variant})`;

export const LOGOS: Record<AppId, Logo> = {
  "claude-code": { kind: "color", svg: claudeCode, source: page("claude-code", "color, MIT") },
  "claude-desktop": { kind: "color", svg: claude, source: page("claude", "color, CC0-1.0") },
  codex: { kind: "themed", day: codexLight, night: codexDark, source: page("codex", "light/dark, brand-use") },
  gemini: { kind: "plate", svg: gemini, source: page("gemini", "default, MIT") },
  antigravity: { kind: "plate", svg: antigravity, source: page("google-antigravity", "default, MIT") },
  grok: { kind: "themed", day: grokLight, night: grokDark, source: page("grok", "light/dark, MIT") },
  copilot: { kind: "themed", day: copilotLight, night: copilotDark, source: page("github-copilot", "light/dark, MIT") },
  cursor: { kind: "themed", day: cursorLight, night: cursorDark, source: page("cursor", "light/dark, CC0-1.0") },
};

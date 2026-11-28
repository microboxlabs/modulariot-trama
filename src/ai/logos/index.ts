import { siClaude, siCursor, siGithubcopilot, siGooglegemini } from "simple-icons";
import antigravity from "../../../design/logos/antigravity.svg?raw";
import grok from "../../../design/logos/grok.svg?raw";
import openai from "../../../design/logos/openai-chatgpt.svg?raw";
import type { AppId } from "../apps";

export interface Logo {
  viewBox: string;
  path: string;
  /** Where the mark comes from. */
  source: string;
}

const SIMPLE_ICONS = "simple-icons 16.37.0 (CC0)";

function fromSvg(svg: string, source: string): Logo {
  const viewBox = /viewBox="([^"]+)"/.exec(svg)?.[1] ?? "0 0 24 24";
  const path = /\sd="([^"]+)"/.exec(svg)?.[1] ?? "";
  return { viewBox, path, source };
}

const claude: Logo = { viewBox: "0 0 24 24", path: siClaude.path, source: `${SIMPLE_ICONS}: Claude` };

/** One single-colour mark per app, drawn with currentColor so it follows the theme. */
export const LOGOS: Record<AppId, Logo> = {
  "claude-code": claude,
  "claude-desktop": claude,
  codex: fromSvg(openai, "design/logos/openai-chatgpt.svg, traced from the installed ChatGPT app icon"),
  gemini: { viewBox: "0 0 24 24", path: siGooglegemini.path, source: `${SIMPLE_ICONS}: Google Gemini` },
  antigravity: fromSvg(antigravity, "design/logos/antigravity.svg, traced from the installed Antigravity app icon"),
  grok: fromSvg(grok, "design/logos/grok.svg, traced from the owner-supplied design/logos/grok.png"),
  copilot: { viewBox: "0 0 24 24", path: siGithubcopilot.path, source: `${SIMPLE_ICONS}: GitHub Copilot` },
  cursor: { viewBox: "0 0 24 24", path: siCursor.path, source: `${SIMPLE_ICONS}: Cursor` },
};

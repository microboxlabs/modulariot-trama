import type { AppId } from "../ai/apps";

export interface ModelChoice {
  /** Value passed to the CLI's model flag; null is "Predeterminado" (no flag). */
  value: string | null;
  label: string;
}

export interface ModelSupport {
  options: ModelChoice[];
  /** Line typed into a running session to switch model; null when it applies from the next conversation. */
  switchCommand: ((value: string) => string) | null;
  source: string;
}

const DEFAULT: ModelChoice = { value: null, label: "Predeterminado" };
const opt = (value: string, label = value): ModelChoice => ({ value, label });

/**
 * Only values each CLI documents (retrieved 2026-11-28). Apps missing here hide the control:
 * Grok Build documents no model names; Copilot's per-client table was not fully readable;
 * Claude Desktop and Cursor do not run inside Trama.
 */
export const MODELS: Partial<Record<AppId, ModelSupport>> = {
  "claude-code": {
    options: [DEFAULT, opt("opus", "Opus"), opt("sonnet", "Sonnet"), opt("haiku", "Haiku"), opt("fable", "Fable"), opt("opusplan", "Opus para planificar")],
    switchCommand: (v) => `/model ${v}`,
    source: "https://code.claude.com/docs/en/model-config",
  },
  codex: {
    options: [DEFAULT, ...["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna"].map((m) => opt(m))],
    switchCommand: null,
    source: "https://learn.chatgpt.com/docs/models",
  },
  gemini: {
    options: [DEFAULT, opt("auto", "Auto"), opt("pro", "Pro"), opt("flash", "Flash"), opt("flash-lite", "Flash-Lite")],
    switchCommand: (v) => `/model set ${v}`,
    source: "https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/model.md",
  },
  antigravity: {
    options: [
      DEFAULT,
      ...["Gemini 4 Neon", "Gemini 4 Carbon", "Gemini 4 Hydrogen", "Orchestrator", "Gemini 3.7 Flash", "Gemini 3.6 Flash", "Gemini 3.1 Pro", "Claude Sonnet 5.5 (thinking)", "Claude Opus 5.5 (thinking)"].map(
        (m) => opt(m),
      ),
    ],
    switchCommand: null,
    source: "https://antigravity.google/docs/models.md",
  },
};

export const modelSupport = (app: AppId | null) => (app ? MODELS[app] ?? null : null);

const KEY = "trama:model:";

export function readModel(project: string, app: AppId): string | null {
  try {
    const v = localStorage.getItem(`${KEY}${project}:${app}`);
    return v && modelSupport(app)?.options.some((o) => o.value === v) ? v : null;
  } catch {
    return null;
  }
}

export function writeModel(project: string, app: AppId, value: string | null) {
  try {
    if (value) localStorage.setItem(`${KEY}${project}:${app}`, value);
    else localStorage.removeItem(`${KEY}${project}:${app}`);
  } catch {
    // a remembered choice is a convenience
  }
}

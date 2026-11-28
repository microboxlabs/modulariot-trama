import type { AppId } from "../ai/apps";
import { readModel } from "./models";

export interface Choice {
  /** Passed to the shell; null is the CLI's own default (no flag). */
  value: string | null;
  label: string;
  hint?: string;
}

export interface Support {
  options: Choice[];
  /** Line typed into a running session to apply a choice; null when it applies from the next conversation. */
  switchCommand: ((value: string | null) => string | null) | null;
  source: string;
}

const AUTO: Choice = { value: null, label: "Auto", hint: "El que elige el modelo" };
const level = (value: string): Choice => ({ value, label: LEVEL_LABELS[value] ?? value });
const LEVEL_LABELS: Record<string, string> = { low: "Bajo", medium: "Medio", high: "Alto", xhigh: "Muy alto", max: "Máximo" };

/**
 * Reasoning effort, only where the CLI documents the levels and how to set them at start
 * (retrieved 2026-11-28). Gemini CLI documents no start flag; Grok Build documents no level list.
 */
export const EFFORT: Partial<Record<AppId, Support>> = {
  "claude-code": {
    options: [AUTO, ...["low", "medium", "high", "xhigh", "max"].map(level)],
    switchCommand: (v) => `/effort ${v ?? "auto"}`,
    source: "https://code.claude.com/docs/en/model-config",
  },
  codex: {
    options: [AUTO, ...["low", "medium", "high", "xhigh"].map(level)],
    switchCommand: (v) => (v ? `/model --reasoning=${v}` : null),
    source: "https://learn.chatgpt.com/docs/config-file/config-reference",
  },
  antigravity: {
    options: [AUTO, ...["low", "medium", "high"].map(level)],
    switchCommand: (v) => (v ? `/effort ${v}` : null),
    source: "https://antigravity.google/docs/cli/commands/effort/",
  },
  copilot: {
    options: [AUTO, ...["low", "medium", "high"].map(level)],
    switchCommand: null,
    source: "https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference",
  },
};

const CLI_DEFAULT: Choice = { value: null, label: "Predeterminado", hint: "Lo que la app usa si no eliges" };

/**
 * Permission modes selectable at start. Never a mode that skips every check, and the default is
 * always the CLI's own (no flag). No CLI documents a command that sets a mode mid-session, only
 * Shift+Tab cycles, so a change applies from the next conversation.
 */
export const PERMISSION: Partial<Record<AppId, Support>> = {
  "claude-code": {
    options: [
      CLI_DEFAULT,
      { value: "default", label: "Preguntar", hint: "Pide permiso antes de editar o ejecutar" },
      { value: "acceptEdits", label: "Aceptar ediciones", hint: "Edita archivos sin preguntar" },
      { value: "plan", label: "Planificar", hint: "Solo lee y propone un plan" },
      { value: "auto", label: "Automático", hint: "Decide solo y pide permiso en lo riesgoso" },
    ],
    switchCommand: null,
    source: "https://code.claude.com/docs/en/permission-modes",
  },
  codex: {
    options: [
      CLI_DEFAULT,
      { value: "read-only", label: "Solo lectura", hint: "Lee; pide permiso para editar o ejecutar" },
      { value: "workspace", label: "Automático", hint: "Edita en el proyecto; pide permiso fuera de él" },
    ],
    switchCommand: null,
    source: "https://learn.chatgpt.com/docs/agent-approvals-security",
  },
  gemini: {
    options: [
      CLI_DEFAULT,
      { value: "default", label: "Preguntar", hint: "Pide permiso para cada acción" },
      { value: "auto_edit", label: "Aceptar ediciones", hint: "Edita archivos sin preguntar" },
      { value: "plan", label: "Planificar", hint: "Solo lee y propone un plan" },
    ],
    switchCommand: null,
    source: "https://geminicli.com/docs/cli/cli-reference/",
  },
  antigravity: {
    options: [
      CLI_DEFAULT,
      { value: "accept-edits", label: "Aceptar ediciones", hint: "Edita archivos sin preguntar" },
      { value: "plan", label: "Planificar", hint: "Solo lee y propone un plan" },
      { value: "auto", label: "Automático", hint: "Decide solo y pide permiso en lo riesgoso" },
    ],
    switchCommand: null,
    source: "https://antigravity.google/docs/cli/modes/",
  },
};

export const effortSupport = (app: AppId | null) => (app ? EFFORT[app] ?? null : null);
export const permissionSupport = (app: AppId | null) => (app ? PERMISSION[app] ?? null : null);

/** Label for a mode a hook reported, e.g. after the person pressed Shift+Tab in the terminal. */
export function liveModeLabel(app: AppId, mode: string | null | undefined): string | null {
  if (!mode) return null;
  const hit = permissionSupport(app)?.options.find((o) => o.value === mode);
  if (hit) return hit.label;
  return mode === "bypassPermissions" ? "Sin permisos" : mode === "dontAsk" ? "No preguntar" : mode;
}

export type ChoiceKind = "effort" | "permission";
const support = (kind: ChoiceKind, app: AppId) => (kind === "effort" ? effortSupport(app) : permissionSupport(app));
const key = (kind: ChoiceKind, project: string, app: AppId) => `trama:${kind}:${project}:${app}`;

export function readChoice(kind: ChoiceKind, project: string, app: AppId): string | null {
  try {
    const v = localStorage.getItem(key(kind, project, app));
    return v && support(kind, app)?.options.some((o) => o.value === v) ? v : null;
  } catch {
    return null;
  }
}

export function writeChoice(kind: ChoiceKind, project: string, app: AppId, value: string | null) {
  try {
    if (value) localStorage.setItem(key(kind, project, app), value);
    else localStorage.removeItem(key(kind, project, app));
  } catch {
    // a remembered choice is a convenience
  }
}

/** What a new session of this app in this project starts with. */
export function launchChoices(project: string, app: AppId) {
  return { model: readModel(project, app), effort: readChoice("effort", project, app), permission: readChoice("permission", project, app) };
}

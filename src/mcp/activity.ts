export interface Activity {
  agent: string;
  text: string;
  at: number;
  boardId: string | null;
  calls: number;
}

const NAMES: [RegExp, string][] = [
  [/^claude[- ]?code/i, "Claude Code"],
  [/^claude[- ]?(ai|desktop)?$/i, "Claude"],
  [/codex/i, "Codex"],
  [/antigravity|^agy/i, "Antigravity CLI"],
  [/gemini/i, "Gemini CLI"],
  [/grok/i, "Grok"],
  [/copilot/i, "Copilot CLI"],
  [/cursor/i, "Cursor"],
];

/** Display name for the client name an MCP client sends in `initialize`. */
export function agentName(raw: string): string {
  const name = raw.trim();
  for (const [re, label] of NAMES) if (re.test(name)) return label;
  return name || "IA";
}

const TOOL_TEXT: Record<string, string> = {
  board_list: "Mirando las pizarras",
  board_get: "Leyendo la pizarra",
  board_open: "Abrió una pizarra",
  board_snapshot: "Revisando cómo quedó",
  board_patch: "Editando",
  board_share_status: "Revisando si está compartida",
  board_export: "Exportando una imagen",
  story_get: "Leyendo lo encontrado",
  story_export: "Preparando un documento",
  board_create: "Creando una pizarra",
  board_delete: "Eliminando una pizarra",
  recipe_list: "Mirando las recetas",
  recipe_install: "Instalando una receta",
};

/** Last thing each agent did, for the live indicator. */
export class ActivityLog {
  private state: Activity | null = null;
  private listeners = new Set<() => void>();

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  get = () => this.state;

  call(client: string, tool: string) {
    this.set({ agent: agentName(client), text: TOOL_TEXT[tool] ?? "Trabajando", boardId: this.state?.boardId ?? null });
  }

  edit(client: string, boardId: string, summary: string) {
    this.set({ agent: agentName(client), text: summary, boardId });
  }

  private set(next: Omit<Activity, "at" | "calls">) {
    this.state = { ...next, at: Date.now(), calls: (this.state?.calls ?? 0) + 1 };
    for (const fn of this.listeners) fn();
  }
}

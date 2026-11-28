import { isDesktop } from "../storage/storage";

export type AppId = "claude-desktop" | "claude-code" | "codex" | "gemini" | "antigravity" | "grok" | "copilot" | "cursor";
export type Registration = "yes" | "other" | "no" | "unknown";

export interface AppStatus {
  id: AppId;
  installed: boolean;
  version: string | null;
  signedIn: boolean | null;
  account: string | null;
  registration: Registration;
  needsRestart: boolean;
}

export type ProviderId = "claude" | "openai" | "google" | "xai" | "github" | "other";

export const PROVIDERS: { id: ProviderId; name: string }[] = [
  { id: "claude", name: "Claude" },
  { id: "openai", name: "OpenAI" },
  { id: "google", name: "Gemini" },
  { id: "xai", name: "xAI Grok" },
  { id: "github", name: "GitHub Copilot" },
  { id: "other", name: "Otras apps" },
];

export interface AppInfo {
  id: AppId;
  name: string;
  provider: ProviderId;
  /** chat: the person talks to it in its own window; cli: an agent in the terminal; editor: a code editor. */
  kind: "chat" | "cli" | "editor";
  pitch: string;
  page: string;
  install?: string;
  /** Has a documented sign-in command Trama can launch. */
  login: boolean;
}

export const APPS: AppInfo[] = [
  {
    id: "claude-desktop",
    provider: "claude",
    name: "Claude Desktop",
    kind: "chat",
    pitch: "Para conversar. Le pides algo y Trama lo dibuja.",
    page: "https://claude.ai/download",
    login: false,
  },
  {
    id: "claude-code",
    provider: "claude",
    name: "Claude Code",
    kind: "cli",
    pitch: "Agente en la terminal, con tu plan de Claude.",
    page: "https://code.claude.com/docs/en/setup",
    install: "curl -fsSL https://claude.ai/install.sh | bash",
    login: true,
  },
  {
    id: "codex",
    provider: "openai",
    name: "Codex CLI",
    kind: "cli",
    pitch: "Agente de OpenAI en la terminal. Usa tu plan de ChatGPT.",
    page: "https://developers.openai.com/codex/cli",
    install: "npm install -g @openai/codex",
    login: true,
  },
  {
    id: "gemini",
    provider: "google",
    name: "Gemini CLI",
    kind: "cli",
    pitch: "Agente de Google en la terminal, para Gemini Code Assist.",
    page: "https://github.com/google-gemini/gemini-cli",
    install: "npm install -g @google/gemini-cli",
    login: true,
  },
  {
    id: "antigravity",
    provider: "google",
    name: "Antigravity CLI",
    kind: "cli",
    pitch: "Agente de Google en la terminal, con tu plan de Google AI.",
    page: "https://www.antigravity.google/docs/mcp?tab=cli",
    login: false,
  },
  {
    id: "grok",
    provider: "xai",
    name: "Grok Build",
    kind: "cli",
    pitch: "Agente de xAI en la terminal, con tu cuenta de Grok.",
    page: "https://docs.x.ai/build/overview",
    install: "curl -fsSL https://x.ai/cli/install.sh | bash",
    login: true,
  },
  {
    id: "copilot",
    provider: "github",
    name: "GitHub Copilot CLI",
    kind: "cli",
    pitch: "Agente de GitHub en la terminal, con tu plan de Copilot.",
    page: "https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli",
    install: "npm install -g @github/copilot",
    login: true,
  },
  {
    id: "cursor",
    provider: "other",
    name: "Cursor",
    kind: "editor",
    pitch: "Editor de código con agente.",
    page: "https://cursor.com/download",
    login: false,
  },
];

export const appInfo = (id: AppId) => APPS.find((a) => a.id === id)!;

export interface Changed {
  status: AppStatus;
  backup: string | null;
}

export interface AppsBackend {
  readonly simulated: boolean;
  detect(): Promise<AppStatus[]>;
  connect(id: AppId): Promise<Changed>;
  disconnect(id: AppId): Promise<Changed>;
  login(id: AppId): Promise<void>;
  /** Hands the prompt to the app; `prefilled` is false when the person must paste it. */
  send(id: AppId, prompt: string): Promise<{ prefilled: boolean }>;
  openPage(url: string): Promise<void>;
}

const invoke = async <T>(cmd: string, args?: Record<string, unknown>) =>
  (await import("@tauri-apps/api/core")).invoke<T>(cmd, args);

class DesktopBackend implements AppsBackend {
  readonly simulated = false;
  detect = () => invoke<AppStatus[]>("ai_apps_detect");
  connect = (id: AppId) => invoke<Changed>("ai_app_connect", { id });
  disconnect = (id: AppId) => invoke<Changed>("ai_app_disconnect", { id });
  login = (id: AppId) => invoke<void>("ai_app_login", { id });
  send = (id: AppId, prompt: string) => invoke<{ prefilled: boolean }>("ai_send", { id, prompt });
  openPage = async (url: string) => (await import("@tauri-apps/plugin-opener")).openUrl(url);
}

/** Browser dev build: no access to the machine, so apps are simulated in memory. */
class SimulatedBackend implements AppsBackend {
  readonly simulated = true;
  private state: AppStatus[] = APPS.map((a) => ({
    id: a.id,
    installed: a.id === "claude-desktop" || a.id === "claude-code",
    version: a.id === "claude-desktop" ? "simulado" : a.id === "claude-code" ? "simulado" : null,
    signedIn: a.id === "claude-code" ? true : null,
    account: null,
    registration: "no",
    needsRestart: a.id === "claude-desktop",
  }));
  private set(id: AppId, patch: Partial<AppStatus>): Changed {
    this.state = this.state.map((s) => (s.id === id ? { ...s, ...patch } : s));
    return { status: this.state.find((s) => s.id === id)!, backup: null };
  }
  detect = async () => {
    await new Promise((r) => setTimeout(r, 700));
    return this.state;
  };
  connect = async (id: AppId) => this.set(id, { registration: "yes" });
  disconnect = async (id: AppId) => this.set(id, { registration: "no" });
  login = async (id: AppId) => void this.set(id, { signedIn: true });
  send = async () => ({ prefilled: false });
  openPage = async (url: string) => void window.open(url, "_blank", "noopener");
}

export const createAppsBackend = (): AppsBackend => (isDesktop() ? new DesktopBackend() : new SimulatedBackend());

export const connected = (s: AppStatus | undefined) => !!s && s.installed && s.registration === "yes";

const ORDER: AppId[] = APPS.map((a) => a.id);

export interface AppsSnapshot {
  status: AppStatus[] | null;
  detecting: boolean;
  busy: Partial<Record<AppId, "connect" | "disconnect" | "login">>;
  error: { id: AppId; message: string } | null;
  backup: { id: AppId; path: string } | null;
  active: AppId | null;
  simulated: boolean;
}

const ACTIVE_KEY = "trama:ai-active";

function readActive(): AppId | null {
  try {
    return localStorage.getItem(ACTIVE_KEY) as AppId | null;
  } catch {
    return null;
  }
}

/** Apps on this machine, Trama's registration in each, and which one the composer sends to. */
export class AiApps {
  private snap: AppsSnapshot;
  private listeners = new Set<() => void>();
  private watching: number | null = null;

  constructor(private backend: AppsBackend) {
    this.snap = { status: null, detecting: false, busy: {}, error: null, backup: null, active: readActive(), simulated: backend.simulated };
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  get = () => this.snap;

  status(id: AppId) {
    return this.snap.status?.find((s) => s.id === id);
  }

  /** The app prompts go to: the chosen one if still connected, else the first connected. */
  activeApp(): AppId | null {
    const { active } = this.snap;
    if (active && connected(this.status(active))) return active;
    return ORDER.find((id) => connected(this.status(id))) ?? null;
  }

  async detect() {
    this.patch({ detecting: true });
    try {
      this.patch({ status: await this.backend.detect() });
    } catch (e) {
      this.patch({ error: { id: "claude-desktop", message: message(e) } });
    } finally {
      this.patch({ detecting: false });
    }
  }

  /** Re-detects every few seconds until `until` holds (an app appears or signs in). */
  watch(until: (s: AppsSnapshot) => boolean) {
    this.unwatch();
    const tick = async () => {
      await this.detect();
      if (until(this.snap)) this.unwatch();
    };
    this.watching = window.setInterval(tick, 3000);
  }

  unwatch() {
    if (this.watching !== null) clearInterval(this.watching);
    this.watching = null;
  }

  async connect(id: AppId) {
    await this.change(id, "connect", () => this.backend.connect(id));
    if (connected(this.status(id)) && !connected(this.status(this.snap.active ?? id))) this.setActive(id);
  }

  disconnect(id: AppId) {
    return this.change(id, "disconnect", () => this.backend.disconnect(id));
  }

  async login(id: AppId) {
    this.patch({ busy: { ...this.snap.busy, [id]: "login" }, error: null });
    try {
      await this.backend.login(id);
      this.watch((s) => s.status?.find((x) => x.id === id)?.signedIn === true);
    } catch (e) {
      this.patch({ error: { id, message: message(e) } });
    } finally {
      this.patch({ busy: { ...this.snap.busy, [id]: undefined } });
    }
  }

  send(id: AppId, prompt: string) {
    return this.backend.send(id, prompt);
  }

  openPage(url: string) {
    return this.backend.openPage(url);
  }

  setActive(id: AppId | null) {
    try {
      if (id) localStorage.setItem(ACTIVE_KEY, id);
      else localStorage.removeItem(ACTIVE_KEY);
    } catch {
      // a remembered choice is a convenience
    }
    this.patch({ active: id });
  }

  dismissNotice() {
    this.patch({ error: null, backup: null });
  }

  private async change(id: AppId, kind: "connect" | "disconnect", run: () => Promise<Changed>) {
    this.patch({ busy: { ...this.snap.busy, [id]: kind }, error: null, backup: null });
    try {
      const { status, backup } = await run();
      this.patch({
        status: (this.snap.status ?? []).map((s) => (s.id === id ? status : s)),
        backup: backup ? { id, path: backup } : null,
      });
    } catch (e) {
      this.patch({ error: { id, message: message(e) } });
    } finally {
      this.patch({ busy: { ...this.snap.busy, [id]: undefined } });
    }
  }

  private patch(p: Partial<AppsSnapshot>) {
    this.snap = { ...this.snap, ...p };
    for (const fn of this.listeners) fn();
  }
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);

const AGENT_APPS: Record<string, AppId> = {
  "Claude Code": "claude-code",
  Claude: "claude-desktop",
  Codex: "codex",
  "Gemini CLI": "gemini",
  "Antigravity CLI": "antigravity",
  Grok: "grok",
  "Copilot CLI": "copilot",
  Cursor: "cursor",
};

/** App for an agent display name from `agentName`, when it is one Trama knows. */
export const appForAgent = (name: string): AppId | null => AGENT_APPS[name] ?? null;

/** Apps grouped by provider in PROVIDERS order; providers without apps in `list` are left out. */
export function byProvider(list: AppInfo[]) {
  return PROVIDERS.map((p) => ({ ...p, apps: list.filter((a) => a.provider === p.id) })).filter((g) => g.apps.length);
}

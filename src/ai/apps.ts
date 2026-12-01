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
  /** The vendor's Windows command, when it differs from `install`. */
  installWindows?: string;
  /** Has a documented sign-in command Trama can launch. */
  login: boolean;
}

export const APPS: AppInfo[] = [
  {
    id: "claude-code",
    provider: "claude",
    name: "Claude Code",
    kind: "cli",
    pitch: "Agente en la terminal, con tu plan de Claude.",
    page: "https://code.claude.com/docs/en/setup",
    install: "curl -fsSL https://claude.ai/install.sh | bash",
    installWindows: "irm https://claude.ai/install.ps1 | iex",
    login: true,
  },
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
    installWindows: "irm https://x.ai/cli/install.ps1 | iex",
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

export const onWindows = () => typeof navigator !== "undefined" && /^Win/.test(navigator.platform);

/** The install command for this system; none when the vendor has no command for it. npm commands work everywhere. */
export function installCommand(info: AppInfo, windows = onWindows()): string | undefined {
  if (!windows) return info.install;
  return info.installWindows ?? (info.install?.startsWith("npm ") ? info.install : undefined);
}

export interface Changed {
  status: AppStatus;
  backup: string | null;
}

/** The person's choices, persisted by the shell (desktop) or the browser. */
export interface Prefs {
  /** The app the composer sends to; set only by the person or adopted once when none was set. */
  active?: AppId | null;
  /** "Seguir sin IA": the onboarding does not open by itself. */
  withoutAi?: boolean;
}

export interface AppsBackend {
  readonly simulated: boolean;
  detect(): Promise<AppStatus[]>;
  connect(id: AppId): Promise<Changed>;
  disconnect(id: AppId): Promise<Changed>;
  /** Hands the prompt to the app; `prefilled` is false when the person must paste it. */
  send(id: AppId, prompt: string): Promise<{ prefilled: boolean }>;
  openPage(url: string): Promise<void>;
  readPrefs(): Promise<Prefs>;
  writePrefs(p: Prefs): Promise<void>;
  /** Removes Trama from every app that has it (as Quitar does) and forgets the choices. */
  reset(): Promise<Removed[]>;
}

export interface Removed {
  id: AppId;
  backup: string | null;
  error: string | null;
}

const invoke = async <T>(cmd: string, args?: Record<string, unknown>) =>
  (await import("@tauri-apps/api/core")).invoke<T>(cmd, args);

class DesktopBackend implements AppsBackend {
  readonly simulated = false;
  detect = () => invoke<AppStatus[]>("ai_apps_detect");
  connect = (id: AppId) => invoke<Changed>("ai_app_connect", { id });
  disconnect = (id: AppId) => invoke<Changed>("ai_app_disconnect", { id });
  send = (id: AppId, prompt: string) => invoke<{ prefilled: boolean }>("ai_send", { id, prompt });
  openPage = async (url: string) => (await import("@tauri-apps/plugin-opener")).openUrl(url);
  readPrefs = () => invoke<Prefs>("ai_prefs_read");
  writePrefs = (prefs: Prefs) => invoke<void>("ai_prefs_write", { prefs });
  reset = () => invoke<Removed[]>("ai_reset");
}

const PREFS_KEY = "trama:ai-prefs";

/** Browser dev build: no access to the machine, so apps are simulated in memory. */
class SimulatedBackend implements AppsBackend {
  readonly simulated = true;
  private state: AppStatus[] = APPS.map((a) => ({
    id: a.id,
    installed: a.id === "claude-desktop" || a.id === "claude-code" || a.id === "codex",
    version: ["claude-desktop", "claude-code", "codex"].includes(a.id) ? "simulado" : null,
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
  send = async () => ({ prefilled: false });
  openPage = async (url: string) => void window.open(url, "_blank", "noopener");
  readPrefs = async (): Promise<Prefs> => {
    try {
      return JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}") as Prefs;
    } catch {
      return {};
    }
  };
  reset = async (): Promise<Removed[]> => {
    const had = this.state.filter((s) => s.registration === "yes").map((s) => s.id);
    for (const id of had) this.set(id, { registration: "no" });
    await this.writePrefs({});
    return had.map((id) => ({ id, backup: null, error: null }));
  };
  writePrefs = async (p: Prefs) => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(p));
    } catch {
      // the browser build keeps choices only as a convenience
    }
  };
}

export const createAppsBackend = (): AppsBackend => (isDesktop() ? new DesktopBackend() : new SimulatedBackend());

export const connected = (s: AppStatus | undefined) => !!s && s.installed && s.registration === "yes";

/** Detection says positively that the app cannot receive prompts (not a transient "unknown"). */
export const unusable = (s: AppStatus | undefined) => !!s && (!s.installed || s.registration === "no" || s.registration === "other");

const ORDER: AppId[] = APPS.map((a) => a.id);

export interface AppsSnapshot {
  status: AppStatus[] | null;
  detecting: boolean;
  busy: Partial<Record<AppId, "connect" | "disconnect" | "login">>;
  error: { id: AppId; message: string } | null;
  backup: { id: AppId; path: string } | null;
  active: AppId | null;
  withoutAi: boolean;
  simulated: boolean;
}

/** Apps on this machine, Trama's registration in each, and which one the composer sends to. */
export class AiApps {
  private snap: AppsSnapshot;
  private listeners = new Set<() => void>();
  private watching: number | null = null;
  private loaded: Promise<void>;

  constructor(private backend: AppsBackend) {
    this.snap = { status: null, detecting: false, busy: {}, error: null, backup: null, active: null, withoutAi: false, simulated: backend.simulated };
    this.loaded = backend.readPrefs().then(
      (p) => this.patch({ active: p.active && ORDER.includes(p.active) ? p.active : null, withoutAi: !!p.withoutAi }),
      () => {},
    );
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  get = () => this.snap;

  status(id: AppId) {
    return this.snap.status?.find((s) => s.id === id);
  }

  /** The app the person chose. Detection never changes it. */
  activeApp(): AppId | null {
    return this.snap.active;
  }

  connectedApps(): AppId[] {
    return ORDER.filter((id) => connected(this.status(id)));
  }

  async detect() {
    await this.loaded;
    this.patch({ detecting: true });
    try {
      this.patch({ status: await this.backend.detect() });
      if (!this.snap.active) {
        const first = this.connectedApps()[0];
        if (first) this.setActive(first);
      }
    } catch (e) {
      this.patch({ error: { id: ORDER[0], message: message(e) } });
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

  /** Registers Trama in the app. It becomes the target only if the person had none. */
  async connect(id: AppId) {
    await this.change(id, "connect", () => this.backend.connect(id));
    if (!this.snap.active && connected(this.status(id))) this.setActive(id);
  }

  async disconnect(id: AppId) {
    await this.change(id, "disconnect", () => this.backend.disconnect(id));
    if (this.snap.active === id && !connected(this.status(id))) this.setActive(null);
  }

  private loginRunner: ((id: AppId) => Promise<void>) | null = null;

  /** Where sign-in runs: the project's session panel, which shows the CLI's own login. */
  setLoginRunner(run: ((id: AppId) => Promise<void>) | null) {
    this.loginRunner = run;
  }

  async login(id: AppId) {
    this.patch({ busy: { ...this.snap.busy, [id]: "login" }, error: null });
    try {
      if (!this.loginRunner) throw new Error("Abre un proyecto para iniciar sesión.");
      await this.loginRunner(id);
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
    this.patch({ active: id });
    void this.savePrefs();
  }

  setWithoutAi(on: boolean) {
    this.patch({ withoutAi: on });
    void this.savePrefs();
  }

  /** Removes Trama from every app, clears the choices and re-detects. */
  async reset(): Promise<Removed[]> {
    this.unwatch();
    const removed = await this.backend.reset();
    this.patch({ active: null, withoutAi: false, error: null, backup: null });
    await this.detect();
    return removed;
  }

  dismissNotice() {
    this.patch({ error: null, backup: null });
  }

  private savePrefs() {
    return this.backend.writePrefs({ active: this.snap.active, withoutAi: this.snap.withoutAi }).catch(() => {});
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

/** The display name `agentName` gives an app's MCP client. */
export const agentForApp = (id: AppId): string => Object.keys(AGENT_APPS).find((name) => AGENT_APPS[name] === id) ?? appInfo(id).name;

/** App for an agent display name from `agentName`, when it is one Trama knows. */
export const appForAgent = (name: string): AppId | null => AGENT_APPS[name] ?? null;

/** Apps grouped by provider in PROVIDERS order; providers without apps in `list` are left out. */
export function byProvider(list: AppInfo[]) {
  return PROVIDERS.map((p) => ({ ...p, apps: list.filter((a) => a.provider === p.id) })).filter((g) => g.apps.length);
}

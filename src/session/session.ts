import type { AppId } from "../ai/apps";
import { parseIndex, titleFrom, upsert, type SessionRecord } from "./sessionIndex";
import { isDesktop } from "../storage/storage";
import { launchChoices } from "./controls";

/** What a hook reports; see src-tauri/src/sessions.rs summarise_hook. */
export interface HookEvent {
  event: "SessionStart" | "UserPromptSubmit" | "PreToolUse" | "PostToolUse" | "Notification" | "Stop" | string;
  at?: number;
  tool?: string | null;
  notification?: "permission" | "idle" | "other" | null;
  finalText?: string | null;
  project?: string | null;
  permissionMode?: string | null;
  effort?: string | null;
  /** From the "Status" event (Claude Code's status line input). */
  contextPercent?: number | null;
  limitPercent?: number | null;
}

/** Figures the CLI reported about the running session; empty when it reports none. */
export interface SessionInfo {
  permissionMode?: string;
  effort?: string;
  contextPercent?: number;
  limitPercent?: number;
}

export type SessionState =
  | { status: "off" }
  | { status: "starting"; app: AppId }
  | { status: "ready"; app: AppId }
  | { status: "working"; app: AppId; tool: string | null }
  | { status: "waiting"; app: AppId; reason: "permission" | "input" }
  | { status: "done"; app: AppId; text: string | null }
  | { status: "ended"; app: AppId; code: number; crashed: boolean };

export type SessionEvent =
  | { type: "start"; app: AppId }
  | { type: "sent" }
  | { type: "interrupted" }
  | { type: "hook"; hook: HookEvent }
  | { type: "exit"; code: number; success: boolean }
  | { type: "stopped" };

const appOf = (s: SessionState): AppId | null => ("app" in s ? s.app : null);

/** Session state from hooks (Claude Code) and process events; never from the screen. */
export function reduce(state: SessionState, e: SessionEvent): SessionState {
  const app = appOf(state);
  switch (e.type) {
    case "start":
      return { status: "starting", app: e.app };
    case "stopped":
      return { status: "off" };
    case "exit":
      return app ? { status: "ended", app, code: e.code, crashed: !e.success } : state;
    case "sent":
      return app && state.status !== "ended" ? { status: "working", app, tool: null } : state;
    case "interrupted":
      return app && (state.status === "working" || state.status === "waiting") ? { status: "ready", app } : state;
    case "hook": {
      if (!app || state.status === "ended" || state.status === "off") return state;
      const h = e.hook;
      switch (h.event) {
        case "SessionStart":
          return state.status === "starting" ? { status: "ready", app } : state;
        case "UserPromptSubmit":
          return { status: "working", app, tool: null };
        case "PreToolUse":
          return { status: "working", app, tool: h.tool ?? null };
        case "PostToolUse":
          return { status: "working", app, tool: null };
        case "Notification":
          if (h.notification === "permission") return { status: "waiting", app, reason: "permission" };
          if (h.notification === "idle") return state.status === "done" ? state : { status: "waiting", app, reason: "input" };
          return state;
        case "Stop":
          return { status: "done", app, text: h.finalText ?? null };
        default:
          return state;
      }
    }
  }
}

/** Short Spanish label for a tool name, e.g. "mcp__trama__board_patch" -> "editando la pizarra". */
export function toolLabel(tool: string | null): string {
  if (!tool) return "pensando";
  const t = tool.replace(/^mcp__trama__/, "");
  const known: Record<string, string> = {
    board_patch: "editando la pizarra",
    board_get: "leyendo la pizarra",
    board_list: "mirando las pizarras",
    board_snapshot: "revisando cómo quedó",
    board_reference: "leyendo la guía de Trama",
    discovery_guide: "leyendo la guía de descubrimiento",
    board_create: "creando una pizarra",
    board_delete: "eliminando una pizarra",
    board_open: "abriendo una pizarra",
    connection_open: "abriendo una conexión",
    board_export: "exportando una imagen",
    story_get: "leyendo lo encontrado",
    story_export: "preparando un documento",
    recipe_list: "mirando las recetas",
    recipe_install: "instalando una receta",
    Bash: "ejecutando un comando",
    Read: "leyendo archivos",
    Write: "escribiendo archivos",
    Edit: "editando archivos",
    Glob: "buscando archivos",
    Grep: "buscando en archivos",
    WebFetch: "leyendo la web",
    WebSearch: "buscando en la web",
  };
  return known[t] ?? `usando ${t}`;
}

const HISTORY = 2_000_000;

export interface StartOptions {
  model?: string | null;
  resume?: string | null;
  sessionId?: string | null;
  images?: string[];
  effort?: string | null;
  permission?: string | null;
}

/** CLIs that accept a session id chosen by Trama, so Trama can list and resume them. */
export const NAMED_SESSIONS: AppId[] = ["claude-code", "grok"];

export interface SessionApi {
  start(
    project: string,
    app: AppId,
    prompt: string | null,
    mode: "new" | "continue" | "login",
    cols: number,
    rows: number,
    opts: StartOptions,
  ): Promise<number>;
  readIndex(project: string): Promise<string>;
  writeIndex(project: string, text: string): Promise<void>;
  write(project: string, data: string): Promise<void>;
  resize(project: string, cols: number, rows: number): Promise<void>;
  stop(project: string): Promise<void>;
  external(project: string, app: AppId): Promise<void>;
}

const invoke = async <T>(cmd: string, args?: Record<string, unknown>) =>
  (await import("@tauri-apps/api/core")).invoke<T>(cmd, args);

export const desktopSessions: SessionApi = {
  start: async (project, app, prompt, mode, cols, rows, opts) =>
    (
      await invoke<{ run: number }>("pty_start", {
        project,
        app,
        prompt,
        mode,
        cols,
        rows,
        model: opts.model ?? null,
        resume: opts.resume ?? null,
        sessionId: opts.sessionId ?? null,
        images: opts.images ?? [],
        effort: opts.effort ?? null,
        permission: opts.permission ?? null,
      })
    ).run,
  readIndex: (project) => invoke<string>("session_index_read", { project }),
  writeIndex: (project, text) => invoke("session_index_write", { project, text }),
  write: (project, data) => invoke("pty_write", { project, data }),
  resize: (project, cols, rows) => invoke("pty_resize", { project, cols, rows }),
  stop: (project) => invoke("pty_stop", { project }),
  external: (project, app) => invoke("pty_external", { project, app }),
};

/** The agent session of one project: state, terminal history and live output. */
export class Session {
  private state: SessionState = { status: "off" };
  private info: SessionInfo = {};
  private run = 0;
  private current: string | null = null;
  private index: SessionRecord[] = [];
  private history = "";
  private listeners = new Set<() => void>();
  private outputs = new Set<(data: string) => void>();
  private off: (() => void)[] = [];
  cols = 100;
  rows = 30;

  constructor(
    private project: string,
    private api: SessionApi = desktopSessions,
  ) {}

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  get = () => this.state;
  getInfo = () => this.info;

  /** Replays the history, then streams new output. */
  attach(fn: (data: string) => void) {
    if (this.history) fn(this.history);
    this.outputs.add(fn);
    return () => this.outputs.delete(fn);
  }

  async listen() {
    if (!isDesktop()) return;
    const { listen } = await import("@tauri-apps/api/event");
    this.off.push(
      await listen<{ project: string; run: number; data: string }>("session-output", (e) => {
        if (e.payload.project !== this.project || e.payload.run !== this.run) return;
        this.history = (this.history + e.payload.data).slice(-HISTORY);
        for (const fn of this.outputs) fn(e.payload.data);
      }),
      await listen<{ project: string; run: number; code: number; success: boolean }>("session-exit", (e) => {
        if (e.payload.project !== this.project || e.payload.run !== this.run) return;
        this.dispatch({ type: "exit", code: e.payload.code, success: e.payload.success });
      }),
      await listen<HookEvent>("agent-hook", (e) => {
        if (e.payload.project && e.payload.project !== this.project) return;
        this.dispatch({ type: "hook", hook: e.payload });
      }),
    );
  }

  dispose() {
    for (const f of this.off) f();
    this.off = [];
  }

  running() {
    return this.state.status !== "off" && this.state.status !== "ended";
  }

  async start(app: AppId, prompt: string | null, mode: "new" | "continue" | "login" = "new", opts: StartOptions = {}) {
    this.history = "";
    this.setInfo({}, true);
    if (mode !== "login") opts = { ...launchChoices(this.project, app), ...opts };
    const named = mode === "new" && !opts.resume && NAMED_SESSIONS.includes(app);
    const sessionId = named ? crypto.randomUUID() : null;
    this.dispatch({ type: "start", app });
    try {
      this.run = await this.api.start(this.project, app, prompt, mode, this.cols, this.rows, { ...opts, sessionId });
    } catch (e) {
      this.dispatch({ type: "exit", code: -1, success: false });
      throw e;
    }
    this.current = sessionId ?? opts.resume ?? null;
    if (this.current) await this.record({ id: this.current, app, at: Date.now(), title: titleFrom(prompt) });
    if (prompt) this.dispatch({ type: "sent" });
  }

  /** Earlier conversations of this project that Trama started and can resume. */
  async sessions(): Promise<SessionRecord[]> {
    if (!isDesktop()) return [];
    this.index = parseIndex(await this.api.readIndex(this.project).catch(() => "[]"));
    return this.index;
  }

  private async record(rec: { id: string; app: AppId; at: number; title?: string }) {
    if (!isDesktop()) return;
    await this.sessions();
    this.index = upsert(this.index, rec);
    await this.api.writeIndex(this.project, JSON.stringify(this.index)).catch(() => {});
  }

  /** Types a prompt into the running agent, as a bracketed paste followed by Enter. */
  async send(text: string) {
    await this.api.write(this.project, `\x1b[200~${text}\x1b[201~`);
    await new Promise((r) => setTimeout(r, 60));
    await this.api.write(this.project, "\r");
    this.dispatch({ type: "sent" });
  }

  /** Stops the agent's current turn without ending the session, as Esc does in the terminal. */
  async interrupt() {
    await this.api.write(this.project, "\x1b");
    this.dispatch({ type: "interrupted" });
  }

  input(data: string) {
    return this.api.write(this.project, data);
  }

  resize(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
    if (this.running()) void this.api.resize(this.project, cols, rows);
  }

  async stop() {
    await this.api.stop(this.project);
    this.dispatch({ type: "stopped" });
  }

  external(app: AppId) {
    return this.api.external(this.project, app);
  }

  private setInfo(patch: SessionInfo, replace = false) {
    const next = replace ? patch : { ...this.info, ...patch };
    if (JSON.stringify(next) === JSON.stringify(this.info)) return;
    this.info = next;
    for (const fn of this.listeners) fn();
  }

  private dispatch(e: SessionEvent) {
    if (e.type === "hook") {
      const h = e.hook;
      const patch: SessionInfo = {};
      if (h.permissionMode) patch.permissionMode = h.permissionMode;
      if (h.effort) patch.effort = h.effort;
      if (typeof h.contextPercent === "number") patch.contextPercent = h.contextPercent;
      if (typeof h.limitPercent === "number") patch.limitPercent = h.limitPercent;
      if (Object.keys(patch).length && this.running()) this.setInfo(patch);
    }
    if (e.type === "hook" && e.hook.event === "Stop" && this.current && "app" in this.state) {
      void this.record({ id: this.current, app: this.state.app, at: Date.now() });
    }
    const next = reduce(this.state, e);
    if (next === this.state) return;
    this.state = next;
    for (const fn of this.listeners) fn();
  }
}

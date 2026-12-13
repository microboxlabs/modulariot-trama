import { simulatedPrepTransport } from "./simulated";
import type {
  Capability,
  CapabilityName,
  CapabilityProgress,
  ColumnProfile,
  FileOptions,
  FileProfile,
  FileRef,
  Manifest,
  PrepError,
  PrepState,
  PrepUsage,
  PrepUpdate,
  Recipe,
  RowsPage,
  RowsTab,
  RunOptions,
} from "./types";

export const MAX_ROWS_PAGE = 500;

export interface PrepTransport {
  state(project: string, recipe: Recipe): Promise<PrepState>;
  run(project: string, recipe: Recipe, options: RunOptions): Promise<{ runId: string }>;
  cancel(project: string, board: string): Promise<void>;
  loadFile(project: string, recipe: Recipe, node: string, file: FileRef): Promise<PrepState>;
  fileProfile(project: string, file: FileRef, options?: FileOptions): Promise<FileProfile>;
  rows(project: string, board: string, node: string, tab: RowsTab, offset: number, limit: number): Promise<RowsPage>;
  profile(project: string, board: string, node: string): Promise<ColumnProfile[]>;
  tables(project: string): Promise<Manifest[]>;
  approve(project: string, board: string, node: string, codeHash: string): Promise<void>;
  capabilities(): Promise<Capability[]>;
  installCapability(name: CapabilityName): Promise<void>;
  usage(): Promise<PrepUsage>;
  listen(fn: (u: PrepUpdate) => void): Promise<() => void>;
  listenProgress(fn: (p: CapabilityProgress) => void): Promise<() => void>;
}

/** A command failure: the `{ code, message }` the app process serialises to a string, or any other error. */
export function prepError(e: unknown): PrepError {
  if (typeof e === "string") {
    try {
      const v = JSON.parse(e) as Partial<PrepError>;
      if (typeof v?.code === "string" && typeof v.message === "string") return { code: v.code, message: v.message };
    } catch {
      return { code: "internal", message: e };
    }
  }
  if (e && typeof e === "object" && typeof (e as PrepError).code === "string") return { code: (e as PrepError).code, message: String((e as PrepError).message) };
  return { code: "internal", message: e instanceof Error ? e.message : String(e) };
}

function nativeTransport(): PrepTransport {
  const call = async <T>(cmd: string, args?: Record<string, unknown>) => {
    try {
      return await (await import("@tauri-apps/api/core")).invoke<T>(cmd, args);
    } catch (e) {
      throw prepError(e);
    }
  };
  const on = async <T>(event: string, fn: (payload: T) => void) => (await import("@tauri-apps/api/event")).listen<T>(event, (e) => fn(e.payload));
  return {
    state: (project, recipe) => call("prep_state", { project, recipe }),
    run: (project, recipe, options) => call("prep_run", { project, recipe, options }),
    cancel: (project, board) => call("prep_cancel", { project, board }),
    loadFile: (project, recipe, node, file) => call("prep_load_file", { project, recipe, node, file }),
    fileProfile: (project, file, options) => call("prep_file_profile", { project, file, ...(options ? { options } : {}) }),
    rows: (project, board, node, tab, offset, limit) => call("prep_rows", { project, board, node, tab, offset, limit: Math.min(limit, MAX_ROWS_PAGE) }),
    profile: (project, board, node) => call("prep_profile", { project, board, node }),
    tables: (project) => call("prep_tables", { project }),
    approve: (project, board, node, codeHash) => call("prep_approve", { project, board, node, codeHash }),
    capabilities: () => call("capability_status"),
    installCapability: (name) => call("capability_install", { name }),
    usage: () => call("prep_usage"),
    listen: (fn) => on("prep-update", fn),
    listenProgress: (fn) => on("capability-progress", fn),
  };
}

export const createPrepTransport = (desktop: boolean): PrepTransport => (desktop ? nativeTransport() : simulatedPrepTransport());

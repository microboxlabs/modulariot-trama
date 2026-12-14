import { isDesktop } from "../storage/storage";

export interface PendingUpdate {
  version: string;
  notes: string;
  date: string | null;
  install(onProgress: (received: number, total: number | null) => void): Promise<void>;
}

export interface UpdateBackend {
  check(): Promise<PendingUpdate | null>;
  relaunch(): Promise<void>;
}

export type UpdateState =
  | { status: "idle" }
  | { status: "checking"; manual: boolean }
  | { status: "current"; manual: boolean }
  | { status: "available"; update: PendingUpdate }
  | { status: "download" }
  | { status: "installing"; update: PendingUpdate; received: number; total: number | null }
  | { status: "error"; manual: boolean; message: string };

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/** The updater plugin's error when a newer version exists and the manifest has no file for this system. */
const noInstaller = (error: unknown) => message(error).includes("in the response `platforms` object");

export class Updater {
  private state: UpdateState = { status: "idle" };
  private readonly listeners = new Set<() => void>();
  constructor(private readonly backend: UpdateBackend | null) {}

  get = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private set(state: UpdateState) {
    this.state = state;
    for (const l of this.listeners) l();
  }

  get available() {
    return !!this.backend;
  }

  /** A start-up check stays silent unless a newer version exists; a manual one always answers. */
  async check(manual: boolean) {
    if (!this.backend || this.state.status === "checking" || this.state.status === "installing") return;
    this.set({ status: "checking", manual });
    try {
      const update = await this.backend.check();
      if (update) this.set({ status: "available", update });
      else this.set(manual ? { status: "current", manual } : { status: "idle" });
    } catch (e) {
      if (noInstaller(e)) this.set({ status: "download" });
      else this.set(manual ? { status: "error", manual, message: message(e) } : { status: "idle" });
    }
  }

  /** Downloads, verifies the signature (the plugin refuses an unsigned or mis-signed file), installs and relaunches. */
  async install() {
    if (!this.backend || this.state.status !== "available") return;
    const { update } = this.state;
    this.set({ status: "installing", update, received: 0, total: null });
    try {
      await update.install((received, total) => this.set({ status: "installing", update, received, total }));
      await this.backend.relaunch();
    } catch (e) {
      this.set({ status: "error", manual: true, message: message(e) });
    }
  }

  dismiss() {
    if (this.state.status !== "installing") this.set({ status: "idle" });
  }
}

export function desktopBackend(): UpdateBackend | null {
  if (!isDesktop()) return null;
  return {
    async check() {
      const { check } = await import("@tauri-apps/plugin-updater");
      const update = await check();
      if (!update) return null;
      return {
        version: update.version,
        notes: update.body ?? "",
        date: update.date ?? null,
        async install(onProgress) {
          let received = 0;
          let total: number | null = null;
          await update.downloadAndInstall((event) => {
            if (event.event === "Started") total = event.data.contentLength ?? null;
            else if (event.event === "Progress") received += event.data.chunkLength;
            onProgress(received, total);
          });
        },
      };
    },
    async relaunch() {
      const { relaunch } = await import("@tauri-apps/plugin-process");
      await relaunch();
    },
  };
}

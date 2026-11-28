import { appInfo, type AppId } from "../ai/apps";
import { effortSupport, permissionSupport } from "../session/controls";
import { modelSupport } from "../session/models";
import type { SessionState } from "../session/session";

/** Which settings the control row shows for the chosen app. */
export function rowControls(app: AppId | null, ready: boolean) {
  const cli = !!app && ready && appInfo(app).kind === "cli";
  return {
    model: cli && !!modelSupport(app),
    effort: cli && !!effortSupport(app),
    permission: cli && !!permissionSupport(app),
  };
}

export type Primary = "send" | "stop" | "idle";

/** The round button at the right of the pill: stop while the agent works and nothing is typed. */
export function primaryAction(draft: string, busy: boolean, agentWorking: boolean): Primary {
  if (draft.trim()) return busy ? "idle" : "send";
  return agentWorking ? "stop" : "idle";
}

/** The session belongs to this app and is in the middle of a turn. */
export function agentWorking(s: SessionState, app: AppId | null): boolean {
  return !!app && "app" in s && s.app === app && (s.status === "working" || s.status === "starting");
}

export type Light = "idle" | "working" | "waiting" | "done" | "crashed" | "ended";

/** Short label and colour class for the status at the right of the control row. */
export function statusLight(s: SessionState): { light: Light; label: string } | null {
  switch (s.status) {
    case "off":
      return null;
    case "starting":
      return { light: "working", label: "Iniciando" };
    case "ready":
      return { light: "idle", label: "Lista" };
    case "working":
      return { light: "working", label: "Trabajando" };
    case "waiting":
      return { light: "waiting", label: s.reason === "permission" ? "Necesita tu permiso" : "Te espera" };
    case "done":
      return { light: "done", label: "Terminó" };
    case "ended":
      return s.crashed ? { light: "crashed", label: "Se cerró con error" } : { light: "ended", label: "Sesión cerrada" };
  }
}

export const FIELD_MAX = 220;

/** Field height for its content: one line at rest, growing to FIELD_MAX, then scrolling. */
export function fieldHeight(scrollHeight: number, line = 22) {
  return Math.max(line, Math.min(scrollHeight, FIELD_MAX));
}

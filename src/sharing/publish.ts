// Runs a confirmed publish: images first, then the board with its connections and credentials.
import type { Assets } from "../board/assets";
import type { BoardDoc } from "../board/document";
import { isDesktop } from "../storage/storage";
import { ShareError } from "./api";
import type { GeneralAccess, PublishRequest, ShareDetail } from "./contract";
import type { PublishPlan } from "./plan";
import type { Sharing } from "./session";

export type StepId = "images" | "connections" | "document";
export type StepState = "pending" | "running" | "done" | "error";
export type Steps = Record<StepId, { state: StepState; detail?: string }>;

export const STEP_LABEL: Record<StepId, string> = { images: "Imágenes", connections: "Conexiones y credenciales", document: "Pizarra" };

export const initialSteps = (plan: Pick<PublishPlan, "images" | "connections">): Steps => ({
  images: { state: plan.images.length ? "pending" : "done", detail: plan.images.length ? `0 de ${plan.images.length}` : "Ninguna" },
  connections: { state: plan.connections.length ? "pending" : "done", detail: plan.connections.length ? undefined : "Ninguna" },
  document: { state: "pending" },
});

export interface PublishInput {
  server: string;
  token: string;
  shareId: string | null;
  board: BoardDoc;
  connectionIds: string[];
  credentialRefs: string[];
  thumbnail: PublishRequest["thumbnail"];
  access: GeneralAccess | null;
}

/** The native failure shape of `share_publish`. */
interface NativeFailure {
  status: number;
  code: string;
  message: string;
  details?: ShareError["details"];
}

async function send(input: PublishInput): Promise<ShareDetail> {
  if (isDesktop()) {
    const { invoke } = await import("@tauri-apps/api/core");
    try {
      return await invoke<ShareDetail>("share_publish", { input });
    } catch (e) {
      const f = e as NativeFailure;
      throw new ShareError(f.status ?? 0, f.code ?? "internal", f.message ?? String(e), f.details);
    }
  }
  if (!import.meta.env.DEV) throw new ShareError(0, "unsupported", "Publicar necesita la app de escritorio.");
  const { devPublish } = await import("./devPublish");
  return devPublish(input);
}

export interface RunOptions {
  sharing: Sharing;
  board: BoardDoc;
  plan: PublishPlan;
  assets: Assets;
  shareId: string | null;
  access: GeneralAccess | null;
  thumbnail: () => Promise<PublishRequest["thumbnail"]>;
  onSteps: (steps: Steps) => void;
}

export async function runPublish(o: RunOptions): Promise<ShareDetail> {
  const api = o.sharing.api;
  const token = o.sharing.token();
  if (!api || !token) throw new ShareError(401, "unauthenticated", "Inicia sesión para publicar.");
  let steps = initialSteps(o.plan);
  const step = (id: StepId, state: StepState, detail?: string) => {
    steps = { ...steps, [id]: { state, detail: detail ?? steps[id].detail } };
    o.onSteps(steps);
  };
  o.onSteps(steps);
  const n = o.plan.images.length;
  if (n) {
    step("images", "running");
    try {
      for (const [i, name] of o.plan.images.entries()) {
        await api.putAsset(name, await o.assets.files.read(o.board.id, name));
        step("images", "running", `${i + 1} de ${n}`);
      }
    } catch (e) {
      step("images", "error");
      throw e;
    }
    step("images", "done");
  }
  if (o.plan.connections.length) step("connections", "running");
  step("document", "running");
  try {
    const share = await send({
      server: api.base,
      token,
      shareId: o.shareId,
      board: { ...o.board, updatedAt: new Date().toISOString() },
      connectionIds: o.plan.connectionIds,
      credentialRefs: o.plan.credentialRefs,
      thumbnail: await o.thumbnail().catch(() => null),
      access: o.shareId ? null : o.access,
    });
    if (o.plan.connections.length) step("connections", "done", `${o.plan.connections.length} enviadas`);
    step("document", "done", `Versión ${share.version}`);
    return share;
  } catch (e) {
    const id = e instanceof ShareError ? e.details?.connectionId ?? e.details?.credentialRef : undefined;
    step(id ? "connections" : "document", "error");
    if (id) step("document", "pending");
    throw e;
  }
}

// Runs a publish: images first, then the board with the rows this computer read and the connections the server runs.
import type { Assets } from "../board/assets";
import type { BoardDoc } from "../board/document";
import { isDesktop } from "../storage/storage";
import { track } from "../telemetry/telemetry";
import { ShareError } from "./api";
import type { GeneralAccess, Invitees, PublishRequest, ShareDetail } from "./contract";
import { withoutPrep, type PublishPlan } from "./plan";
import type { Sharing } from "./session";
import { fitData, type BoardData } from "./snapshot";

export interface PublishInput {
  server: string;
  token: string;
  organization: string | null;
  shareId: string | null;
  board: BoardDoc;
  connectionIds: string[];
  credentialRefs: string[];
  thumbnail: PublishRequest["thumbnail"];
  access: GeneralAccess | null;
  invites: Invitees | null;
  data: BoardData;
}

/** The native failure shape of `share_publish`. */
interface NativeFailure {
  status: number;
  code: string;
  message: string;
  details?: NonNullable<ShareError["details"]>;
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
  /** First publish only. */
  access: GeneralAccess | null;
  invites: Invitees | null;
  thumbnail: () => Promise<PublishRequest["thumbnail"]>;
  /** The rows this computer last read. */
  data: () => Promise<BoardData>;
}

export async function runPublish(o: RunOptions): Promise<ShareDetail> {
  const api = o.sharing.api;
  const token = o.sharing.token();
  if (!api || !token) throw new ShareError(401, "unauthenticated", "Inicia sesión para publicar.");
  await o.plan.images.reduce<Promise<void>>((prev, name) => prev.then(async () => api.putAsset(name, await o.assets.files.read(o.board.id, name))), Promise.resolve());
  const first = !o.shareId;
  const invites = first && o.invites && (o.invites.emails.length || o.invites.teams.length) ? o.invites : null;
  const detail = await send({
    server: api.base,
    token,
    organization: o.sharing.organization(),
    shareId: o.shareId,
    board: { ...withoutPrep(o.board), updatedAt: new Date().toISOString() },
    connectionIds: o.plan.connectionIds,
    credentialRefs: o.plan.credentialRefs,
    thumbnail: await o.thumbnail().catch(() => null),
    access: first ? o.access : null,
    invites,
    data: fitData(await o.data().catch(() => ({}))),
  });
  track("board_published");
  return detail;
}

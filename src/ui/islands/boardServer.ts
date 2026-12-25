// Gives each enrolled island a runner on the sharing server, so it answers the queries of shared boards.
import { ShareError, type SharingApi } from "../../sharing/api";
import type { CreatedRunner } from "../../sharing/contract";
import type { Island, IslandsApi } from "../../platform/islands";
import type { Sealer } from "../../platform/seal";

export type LinkState = { key: string; status: "working" | "done" } | { key: string; status: "failed"; message: string };

export interface LinkDeps {
  runners: Pick<SharingApi, "createRunner" | "deleteRunner">;
  /** The sharing server URL the island connects to. */
  server: string;
  islands: Pick<IslandsApi, "putBoardServer">;
  sealer: Pick<Sealer, "boardServer">;
}

/** Enrolled, with a public key, and no board-server key sealed with it. */
export function needsBoardServer(island: Island): boolean {
  if (island.status !== "ENROLLED" || !island.encryptionKey || !island.encryptionKeyId) return false;
  return island.boardServer?.encryptionKeyId !== island.encryptionKeyId;
}

const RUNNER_NAME_MAX = 80;

function message(e: unknown): string {
  if (e instanceof ShareError && e.code === "runner_limit") return "El servidor de pizarras compartidas no admite más islas conectadas.";
  return e instanceof Error ? e.message : String(e);
}

/** Ignores a runner the sharing server no longer has, or that belongs to someone else. */
export async function deleteRunner(runners: Pick<SharingApi, "deleteRunner">, id: string): Promise<void> {
  try {
    await runners.deleteRunner(id);
  } catch (e) {
    if (!(e instanceof ShareError && e.status === 404)) throw e;
  }
}

/** One attempt per island and key: a failed one waits for `retry` or a new key. */
export class BoardServerLinks {
  private readonly states = new Map<string, LinkState>();
  private readonly listeners = new Set<() => void>();
  version = 0;

  /** `deps` returns null while the sharing server is not ready. */
  constructor(private readonly deps: () => LinkDeps | null) {}

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  stateOf(island: Island): LinkState | null {
    const state = this.states.get(island.id);
    return state && state.key === island.encryptionKeyId ? state : null;
  }

  sync(islands: readonly Island[]): void {
    if (!this.deps()) return;
    for (const island of islands) {
      if (needsBoardServer(island) && !this.stateOf(island)) void this.link(island);
    }
  }

  retry(island: Island): void {
    if (!this.deps() || this.stateOf(island)?.status !== "failed" || !needsBoardServer(island)) return;
    void this.link(island);
  }

  private set(id: string, state: LinkState) {
    this.states.set(id, state);
    this.version++;
    this.listeners.forEach((fn) => fn());
  }

  private async link(island: Island): Promise<void> {
    const deps = this.deps()!;
    const key = island.encryptionKeyId!;
    this.set(island.id, { key, status: "working" });
    let runner: CreatedRunner | null = null;
    try {
      runner = await deps.runners.createRunner([...island.name.trim()].slice(0, RUNNER_NAME_MAX).join(""));
      const { sealed } = await deps.sealer.boardServer(deps.server, runner.token, island.encryptionKey!);
      await deps.islands.putBoardServer(island.id, { runnerId: runner.id, sealed, encryptionKeyId: key });
    } catch (e) {
      if (runner) await deleteRunner(deps.runners, runner.id).catch(() => {});
      this.set(island.id, { key, status: "failed", message: message(e) });
      return;
    }
    this.set(island.id, { key, status: "done" });
    const old = island.boardServer?.runnerId;
    if (old && old !== runner.id) await deleteRunner(deps.runners, old).catch(() => {});
  }
}

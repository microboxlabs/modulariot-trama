import { describe, expect, it, vi } from "vitest";
import type { Island } from "../../platform/islands";
import { ShareError } from "../../sharing/api";
import type { CreatedRunner } from "../../sharing/contract";
import { BoardServerLinks, needsBoardServer, type LinkDeps } from "./boardServer";

const KEY = "k".repeat(43);

const island = (over: Partial<Island> = {}): Island => ({
  id: "i1",
  name: "Bodega",
  placement: "CUSTOMER_NETWORK",
  status: "ENROLLED",
  online: true,
  transport: null,
  lastSeenAt: null,
  enrolledAt: null,
  createdAt: null,
  version: null,
  encryptionKey: KEY,
  encryptionKeyId: "a1a1a1a1a1a1a1a1",
  plan: null,
  health: null,
  connections: [],
  boardServer: null,
  effective: null,
  lastRun: null,
  ...over,
});

const runner = (id: string): CreatedRunner => ({ id, name: "Bodega", createdAt: "2026-12-24T10:00:00Z", lastSeenAt: null, online: false, connections: [], token: `${id}.secreto` });

function deps(over: Partial<{ create: () => Promise<CreatedRunner>; put: () => Promise<void> }> = {}) {
  const d = {
    runners: { createRunner: vi.fn(over.create ?? (async () => runner("N".repeat(22)))), deleteRunner: vi.fn(async () => {}) },
    server: "https://trama.example.com",
    islands: { putBoardServer: vi.fn(over.put ?? (async () => {})) },
    sealer: { boardServer: vi.fn(async () => ({ sealed: "c2VsbGFkbw==" })) },
  } satisfies LinkDeps;
  return d;
}

const settled = () => new Promise((r) => setTimeout(r, 0));

describe("board-server key of an island", () => {
  it("is needed once the island is enrolled and has no key sealed with its current one", () => {
    expect(needsBoardServer(island())).toBe(true);
    expect(needsBoardServer(island({ status: "PENDING" }))).toBe(false);
    expect(needsBoardServer(island({ encryptionKey: null }))).toBe(false);
    expect(needsBoardServer(island({ boardServer: { runnerId: "R".repeat(22), encryptionKeyId: "a1a1a1a1a1a1a1a1", updatedAt: null } }))).toBe(false);
    expect(needsBoardServer(island({ boardServer: { runnerId: "R".repeat(22), encryptionKeyId: "0000000000000000", updatedAt: null } }))).toBe(true);
  });

  it("creates a runner, seals its token and replaces the runner of the old key", async () => {
    const d = deps();
    const links = new BoardServerLinks(() => d);
    const stale = island({ name: "x".repeat(90), boardServer: { runnerId: "O".repeat(22), encryptionKeyId: "0000000000000000", updatedAt: null } });
    links.sync([stale]);
    links.sync([stale]);
    await settled();
    expect(d.runners.createRunner).toHaveBeenCalledTimes(1);
    expect(d.runners.createRunner).toHaveBeenCalledWith("x".repeat(80));
    expect(d.sealer.boardServer).toHaveBeenCalledWith("https://trama.example.com", `${"N".repeat(22)}.secreto`, KEY);
    expect(d.islands.putBoardServer).toHaveBeenCalledWith("i1", { runnerId: "N".repeat(22), sealed: "c2VsbGFkbw==", encryptionKeyId: "a1a1a1a1a1a1a1a1" });
    expect(d.runners.deleteRunner).toHaveBeenCalledWith("O".repeat(22));
    expect(links.stateOf(stale)?.status).toBe("done");
  });

  it("deletes the new runner when the platform refuses the key, and tries again on retry", async () => {
    const put = vi.fn().mockRejectedValueOnce(new Error("La plataforma no respondió.")).mockResolvedValueOnce(undefined);
    const d = deps({ put });
    const links = new BoardServerLinks(() => d);
    links.sync([island()]);
    await settled();
    expect(d.runners.deleteRunner).toHaveBeenCalledWith("N".repeat(22));
    expect(links.stateOf(island())).toEqual({ key: "a1a1a1a1a1a1a1a1", status: "failed", message: "La plataforma no respondió." });
    links.sync([island()]);
    expect(d.runners.createRunner).toHaveBeenCalledTimes(1);
    links.retry(island());
    await settled();
    expect(d.runners.createRunner).toHaveBeenCalledTimes(2);
    expect(links.stateOf(island())?.status).toBe("done");
  });

  it("says when the sharing server has no room for another runner", async () => {
    const d = deps({ create: async () => Promise.reject(new ShareError(409, "runner_limit", "limit")) });
    const links = new BoardServerLinks(() => d);
    links.sync([island()]);
    await settled();
    expect(links.stateOf(island())).toMatchObject({ status: "failed", message: "El servidor de pizarras compartidas no admite más islas conectadas." });
  });

  it("keeps the runners it could not delete and deletes them on the next sync", async () => {
    const create = vi.fn().mockResolvedValueOnce(runner("N".repeat(22))).mockResolvedValueOnce(runner("M".repeat(22)));
    const put = vi.fn().mockRejectedValueOnce(new Error("La plataforma no respondió.")).mockResolvedValueOnce(undefined);
    const d = deps({ create, put });
    const unreachable = new Error("No se pudo contactar al servidor de compartir.");
    d.runners.deleteRunner.mockRejectedValueOnce(unreachable).mockRejectedValueOnce(unreachable);
    const links = new BoardServerLinks(() => d);
    const stale = island({ boardServer: { runnerId: "O".repeat(22), encryptionKeyId: "0000000000000000", updatedAt: null } });
    links.sync([stale]);
    await settled();
    links.retry(stale);
    await settled();
    expect(links.stateOf(stale)?.status).toBe("done");
    expect(d.islands.putBoardServer).toHaveBeenLastCalledWith("i1", expect.objectContaining({ runnerId: "M".repeat(22) }));
    expect(d.runners.deleteRunner.mock.calls).toEqual([["N".repeat(22)], ["O".repeat(22)]]);
    links.sync([]);
    await settled();
    expect(d.runners.deleteRunner.mock.calls.slice(2)).toEqual([["N".repeat(22)], ["O".repeat(22)]]);
    links.sync([]);
    await settled();
    expect(d.runners.deleteRunner).toHaveBeenCalledTimes(4);
  });

  it.each(["fails", "succeeds"])("keeps the state of the island's new key when the link for its old key %s later", async (end) => {
    let finish!: () => void;
    const first = new Promise<CreatedRunner>((resolve, reject) => {
      finish = () => (end === "fails" ? reject(new Error("No se pudo contactar al servidor de compartir.")) : resolve(runner("A".repeat(22))));
    });
    const create = vi.fn().mockReturnValueOnce(first).mockReturnValue(new Promise<CreatedRunner>(() => {}));
    const d = deps({ create });
    const links = new BoardServerLinks(() => d);
    const rotated = island({ encryptionKeyId: "b2b2b2b2b2b2b2b2" });
    links.sync([island()]);
    links.sync([rotated]);
    finish();
    await settled();
    expect(links.stateOf(rotated)).toEqual({ key: "b2b2b2b2b2b2b2b2", status: "working" });
    links.sync([rotated]);
    expect(d.runners.createRunner).toHaveBeenCalledTimes(2);
  });

  it("does nothing while the sharing server is not ready", async () => {
    const links = new BoardServerLinks(() => null);
    links.sync([island()]);
    await settled();
    expect(links.stateOf(island())).toBeNull();
  });
});

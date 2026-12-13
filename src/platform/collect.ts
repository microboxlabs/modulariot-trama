// Reads what the usage counters need from this computer: every project's boards and agent conversations.
import type { BoardDoc } from "../board/document";
import { KINDS } from "../board/kinds";
import type { Project } from "../projects/projects";
import { desktopSessions } from "../session/session";
import { parseIndex } from "../session/sessionIndex";
import type { Sharing } from "../sharing/session";
import { createStorage } from "../storage/storage";
import type { PrepUsage } from "../prep/types";
import { DAY_MS, NO_PREP_USAGE, type UsageExtras } from "./usage";

const MAX_PAGES = 10;

async function sharedCount(sharing: Sharing, boardIds: Set<string>): Promise<number> {
  const api = sharing.api;
  if (!api || sharing.get().status !== "ready") return 0;
  let n = 0;
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await api.list("mine", { cursor, limit: 100 });
    n += res.items.filter((i) => i.boardId && boardIds.has(i.boardId)).length;
    cursor = res.nextCursor;
    if (!cursor) break;
  }
  return n;
}

/** `sessionsWithAgent`: conversations started since the last report, or in the last day. `prepUsage`: the day's data-preparation runs. */
export async function collectUsage(projects: readonly Project[], sharing: Sharing, prepUsage: () => Promise<PrepUsage>, since: number | null, now = Date.now()) {
  const from = since ?? now - DAY_MS;
  const perProject = await Promise.all(
    projects.map(async (p) => {
      const [docs, index] = await Promise.all([createStorage(p.id).documents().catch((): BoardDoc[] => []), desktopSessions.readIndex(p.id).catch(() => "[]")]);
      return { docs, sessions: parseIndex(index).filter((r) => r.startedAt > from).length };
    }),
  );
  const boards = perProject.flatMap((r) => r.docs);
  const sessions = perProject.reduce((n, r) => n + r.sessions, 0);
  const ids = new Set(boards.filter((b) => !b.archivedAt).map((b) => b.id));
  const [shared, prep] = await Promise.all([sharedCount(sharing, ids).catch(() => 0), prepUsage().catch(() => NO_PREP_USAGE)]);
  const extras: UsageExtras = { sharedBoards: shared, sessionsWithAgent: sessions, prep };
  return { boards, extras, viewKinds: KINDS.map((k) => k.id) };
}

// Reads what the usage counters need from this computer: every project's boards and agent conversations.
import { isActiveBoard, type BoardDoc } from "../board/document";
import { KINDS } from "../board/kinds";
import type { Project } from "../projects/projects";
import { desktopSessions } from "../session/session";
import { parseIndex } from "../session/sessionIndex";
import type { Sharing } from "../sharing/session";
import { createStorage } from "../storage/storage";
import { DAY_MS, type UsageExtras } from "./usage";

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

/** `sessionsWithAgent`: conversations started since the last report, or in the last day. */
export async function collectUsage(projects: readonly Project[], sharing: Sharing, since: number | null, now = Date.now()) {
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
  const extras: UsageExtras = { sharedBoards: await sharedCount(sharing, ids).catch(() => 0), sessionsWithAgent: sessions };
  return { boards, extras, viewKinds: KINDS.map((k) => k.id) };
}

/** Boards that are not archived, in every project on this computer: the `boards` counter, from the board lists. */
export async function activeBoardCount(projects: readonly Project[]): Promise<number> {
  const lists = await Promise.all(projects.map((p) => createStorage(p.id).list().catch(() => [])));
  return lists.flat().filter(isActiveBoard).length;
}

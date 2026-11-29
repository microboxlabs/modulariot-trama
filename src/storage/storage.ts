import { parseBoard, summarize, type BoardDoc, type BoardSummary } from "../board/document";

export interface BoardStorage {
  list(): Promise<BoardSummary[]>;
  documents(): Promise<BoardDoc[]>;
  load(id: string): Promise<BoardDoc>;
  save(doc: BoardDoc): Promise<void>;
  remove(id: string, verify?: (stored: BoardDoc | null) => void): Promise<boolean>;
  setArchived(id: string, archived: boolean): Promise<string | null>;
}

const byRecent = (a: BoardSummary, b: BoardSummary) => b.updatedAt.localeCompare(a.updatedAt);

const KEY = "trama:board:";

abstract class BoardCollection {
  abstract documents(): Promise<BoardDoc[]>;
  async list() {
    return (await this.documents()).map(summarize).sort(byRecent);
  }
}

class BrowserStorage extends BoardCollection implements BoardStorage {
  async documents() {
    const out: BoardDoc[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(KEY)) continue;
      try {
        out.push(parseBoard(localStorage.getItem(key)!));
      } catch {
        // an unreadable entry is left out of the list, not deleted
      }
    }
    return out;
  }
  load(id: string) {
    return Promise.resolve().then(() => this.read(id));
  }
  private read(id: string) {
    const text = localStorage.getItem(KEY + id);
    if (!text) throw new Error(`No existe la pizarra ${id}`);
    return parseBoard(text);
  }
  async save(doc: BoardDoc) {
    const text = localStorage.getItem(KEY + doc.id);
    const saved = text ? this.parseSaved(text) : null;
    const next = { ...doc };
    if (saved) {
      if (saved.archivedAt === undefined) delete next.archivedAt;
      else next.archivedAt = saved.archivedAt;
    }
    localStorage.setItem(KEY + doc.id, JSON.stringify(next));
  }
  private parseSaved(text: string) {
    try { return parseBoard(text); } catch { return null; }
  }
  setArchived(id: string, archived: boolean) {
    return Promise.resolve().then(() => {
      const doc = { ...this.read(id), updatedAt: new Date().toISOString() };
      if (archived) doc.archivedAt ||= doc.updatedAt;
      else delete doc.archivedAt;
      localStorage.setItem(KEY + id, JSON.stringify(doc));
      return doc.archivedAt ?? null;
    });
  }
  async remove(id: string, verify?: (stored: BoardDoc | null) => void) {
    const text = localStorage.getItem(KEY + id);
    verify?.(text === null ? null : parseBoard(text));
    localStorage.removeItem(KEY + id);
    return true;
  }
}

const invoke = async <T>(cmd: string, args?: Record<string, unknown>) =>
  (await import("@tauri-apps/api/core")).invoke<T>(cmd, args);

/** Boards of one project folder, read and written by the shell inside that folder only. */
class ProjectStorage extends BoardCollection implements BoardStorage {
  constructor(private project: string) { super(); }

  async documents() {
    const out: BoardDoc[] = [];
    for (const text of await invoke<string[]>("boards_list", { project: this.project })) {
      try {
        out.push(parseBoard(text));
      } catch {
        // same rule as the browser storage
      }
    }
    return out;
  }
  async load(id: string) {
    return parseBoard(await invoke<string>("board_read", { project: this.project, id }));
  }
  async save(doc: BoardDoc) {
    await invoke("board_write", { project: this.project, id: doc.id, text: JSON.stringify(doc) });
  }
  setArchived(id: string, archived: boolean) {
    return invoke<string | null>("board_set_archived", {
      project: this.project, id, archived, updatedAt: new Date().toISOString(),
    });
  }
  async remove(id: string, verify?: (stored: BoardDoc | null) => void) {
    const args = { project: this.project, id };
    if (!verify) return invoke<boolean>("board_delete", args);
    const expected = await invoke<string>("board_read", args).catch(() => null);
    verify(expected === null ? null : parseBoard(expected));
    return invoke<boolean>("board_delete", { ...args, expected });
  }
}

export const isDesktop = () => "__TAURI_INTERNALS__" in window;

export function createStorage(project: string): BoardStorage {
  return isDesktop() ? new ProjectStorage(project) : new BrowserStorage();
}

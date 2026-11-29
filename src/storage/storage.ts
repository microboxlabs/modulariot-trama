import { parseBoard, summarize, type BoardDoc, type BoardSummary } from "../board/document";

export interface BoardStorage {
  list(): Promise<BoardSummary[]>;
  documents(): Promise<BoardDoc[]>;
  load(id: string): Promise<BoardDoc>;
  save(doc: BoardDoc): Promise<void>;
  remove(id: string, verify?: (stored: BoardDoc | null) => void): Promise<boolean>;
  setArchived(id: string, archived: boolean): Promise<void>;
}

const byRecent = (a: BoardSummary, b: BoardSummary) => b.updatedAt.localeCompare(a.updatedAt);

const KEY = "trama:board:";

abstract class BoardCollection {
  abstract documents(): Promise<BoardDoc[]>;
  abstract load(id: string): Promise<BoardDoc>;
  abstract save(doc: BoardDoc): Promise<void>;
  async list() {
    return (await this.documents()).map(summarize).sort(byRecent);
  }

  async setArchived(id: string, archived: boolean) {
    const doc = { ...await this.load(id), updatedAt: new Date().toISOString() };
    if (archived) doc.archivedAt ??= doc.updatedAt;
    else delete doc.archivedAt;
    await this.save(doc);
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
  async load(id: string) {
    const text = localStorage.getItem(KEY + id);
    if (!text) throw new Error(`No existe la pizarra ${id}`);
    return parseBoard(text);
  }
  async save(doc: BoardDoc) {
    localStorage.setItem(KEY + doc.id, JSON.stringify(doc));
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

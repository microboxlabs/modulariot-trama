import { parseBoard, summarize, type BoardDoc, type BoardSummary } from "../board/document";

export interface BoardStorage {
  list(): Promise<BoardSummary[]>;
  load(id: string): Promise<BoardDoc>;
  save(doc: BoardDoc): Promise<void>;
  remove(id: string): Promise<void>;
}

const byRecent = (a: BoardSummary, b: BoardSummary) => b.updatedAt.localeCompare(a.updatedAt);

const KEY = "miot-data:board:";

class BrowserStorage implements BoardStorage {
  async list() {
    const out: BoardSummary[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(KEY)) continue;
      try {
        out.push(summarize(parseBoard(localStorage.getItem(key)!)));
      } catch {
        // an unreadable entry is left out of the list, not deleted
      }
    }
    return out.sort(byRecent);
  }
  async load(id: string) {
    const text = localStorage.getItem(KEY + id);
    if (!text) throw new Error(`No existe la pizarra ${id}`);
    return parseBoard(text);
  }
  async save(doc: BoardDoc) {
    localStorage.setItem(KEY + doc.id, JSON.stringify(doc));
  }
  async remove(id: string) {
    localStorage.removeItem(KEY + id);
  }
}

const DIR = "boards";
const EXT = ".miotdata";

class DesktopStorage implements BoardStorage {
  private ready: Promise<typeof import("@tauri-apps/plugin-fs")> | null = null;

  private fs() {
    this.ready ??= import("@tauri-apps/plugin-fs").then(async (fs) => {
      await fs.mkdir(DIR, { baseDir: fs.BaseDirectory.AppData, recursive: true });
      return fs;
    });
    return this.ready;
  }

  async list() {
    const fs = await this.fs();
    const baseDir = fs.BaseDirectory.AppData;
    const out: BoardSummary[] = [];
    for (const entry of await fs.readDir(DIR, { baseDir })) {
      if (!entry.isFile || !entry.name.endsWith(EXT)) continue;
      try {
        out.push(summarize(parseBoard(await fs.readTextFile(`${DIR}/${entry.name}`, { baseDir }))));
      } catch {
        // same rule as the browser storage
      }
    }
    return out.sort(byRecent);
  }
  async load(id: string) {
    const fs = await this.fs();
    return parseBoard(
      await fs.readTextFile(`${DIR}/${id}${EXT}`, { baseDir: fs.BaseDirectory.AppData }),
    );
  }
  async save(doc: BoardDoc) {
    const fs = await this.fs();
    await fs.writeTextFile(`${DIR}/${doc.id}${EXT}`, JSON.stringify(doc), {
      baseDir: fs.BaseDirectory.AppData,
    });
  }
  async remove(id: string) {
    const fs = await this.fs();
    await fs.remove(`${DIR}/${id}${EXT}`, { baseDir: fs.BaseDirectory.AppData });
  }
}

export const isDesktop = () => "__TAURI_INTERNALS__" in window;

export function createStorage(): BoardStorage {
  return isDesktop() ? new DesktopStorage() : new BrowserStorage();
}

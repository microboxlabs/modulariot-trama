// Pictures of the boards that read a published table, drawn off screen and kept per board.
import { isQueryNode, PROJECT_SCOPED, type BoardDoc, type BoardQuery } from "../board/document";
import type { StateSource } from "../board/feed";
import type { QueryState } from "../live/client";
import type { Reading } from "../live/data";
import type { Manifest } from "./types";
import type { TableReaders } from "./readers";

export interface Size {
  w: number;
  h: number;
}

/** The miniature on a table card and the one in its sheet, in CSS pixels. */
export const CARD: Size = { w: 64, h: 40 };
export const SHEET: Size = { w: 200, h: 120 };
const SIZES = [CARD, SHEET];

/** Pictures drawn at once; the others wait. */
export const MAX_RENDERS = 2;

export interface ReaderLook {
  id: string;
  title: string;
  /** Null until the picture is ready. */
  picture: CanvasImageSource | null;
  quality: "example" | "sample" | undefined;
}

export interface MiniatureDeps {
  readers: TableReaders;
  /** The project's published tables. */
  tables(): Promise<Manifest[]>;
  /** The rows this computer last read of a query on another connection. */
  read(q: BoardQuery): Promise<QueryState | null>;
  /** Runs a query on the project connection. */
  runProject(q: BoardQuery): Promise<Omit<Reading, "at" | "quality">>;
  /** Draws `doc` in view mode with `rows`, once per size, in the current theme. */
  draw(doc: BoardDoc, rows: StateSource, sizes: readonly Size[]): Promise<CanvasImageSource[]>;
  theme(): string;
}

interface Entry {
  stamp: string;
  pictures: CanvasImageSource[];
}

const sizeIndex = (s: Size) => SIZES.findIndex((x) => x.w === s.w && x.h === s.h);

/** Rows of every query of `doc`: its project queries run now, the others as this computer last read them. */
export async function readerRows(doc: BoardDoc, deps: Pick<MiniatureDeps, "readers" | "read" | "runProject">): Promise<StateSource> {
  const states = new Map<string, QueryState>();
  const ids = new Set(Object.values(doc.nodes).flatMap((n) => (isQueryNode(n) && doc.queries[n.queryId] ? [n.queryId] : [])));
  await Promise.all(
    [...ids].map(async (id) => {
      const q = doc.queries[id];
      if (q.connectionId !== PROJECT_SCOPED) {
        const s = await deps.read(q).catch(() => null);
        if (s?.reading) states.set(id, s);
        return;
      }
      const r = await deps.runProject(q).catch(() => null);
      if (!r) return;
      const quality = deps.readers.qualityOf(q);
      const reading: Reading = { ...r, at: new Date().toISOString(), ...(quality ? { quality } : {}) };
      states.set(id, { key: id, status: "vivo", paused: false, everySeconds: q.refresh.everySeconds, origin: "live", reading });
    }),
  );
  return { state: (id) => (id ? states.get(id) : undefined) };
}

/**
 * The pictures of reader boards at the card and sheet sizes. A picture is asked for from the draw loop and
 * drawn later, at most MAX_RENDERS at once; it is drawn again when its board is saved, when a run publishes
 * a table it reads, and in the other theme.
 */
export class Miniatures {
  private readonly entries = new Map<string, Entry>();
  private readonly generation = new Map<string, number>();
  private readonly queue: string[] = [];
  private readonly busy = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private disposed = false;
  /** Milliseconds the last pictures took, rows included. */
  lastMs = 0;
  version = 0;

  private readonly offReaders: () => void;

  constructor(private readonly deps: MiniatureDeps) {
    this.offReaders = deps.readers.subscribe(() => this.changed());
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private changed() {
    this.version++;
    this.listeners.forEach((fn) => fn());
  }

  dispose() {
    this.disposed = true;
    this.offReaders();
    this.queue.length = 0;
  }

  /** The theme changed: every picture is drawn again when next asked for. */
  themeChanged() {
    this.changed();
  }

  private stamp(board: string): string | null {
    const doc = this.deps.readers.doc(board);
    return doc ? `${doc.updatedAt}|${this.generation.get(board) ?? 0}|${this.deps.theme()}` : null;
  }

  /** The picture of `board` at `size`, null until one is drawn; asks for a new one when it is out of date. */
  picture(board: string, size: Size): CanvasImageSource | null {
    const stamp = this.stamp(board);
    if (!stamp) return null;
    const e = this.entries.get(board);
    if (e?.stamp !== stamp) this.want(board);
    return e?.pictures[sizeIndex(size)] ?? null;
  }

  /** The boards that read table `name`, with their pictures at `size`. */
  looks(name: string, size: Size): ReaderLook[] {
    return this.deps.readers.readers(name).map((r) => ({ ...r, picture: this.picture(r.id, size), quality: this.deps.readers.boardQuality(r.id) }));
  }

  /** Reads the published tables again. */
  async loadTables(): Promise<void> {
    this.deps.readers.setTables(await this.deps.tables());
  }

  /** A run of `board` ended: the tables are read again and the boards that read the ones it publishes are drawn with the new rows. */
  async published(board: string): Promise<void> {
    await this.loadTables();
    const ids = new Set(this.deps.readers.publishedBy(board).flatMap((t) => this.deps.readers.readers(t).map((r) => r.id)));
    for (const id of ids) this.generation.set(id, (this.generation.get(id) ?? 0) + 1);
    if (ids.size) this.changed();
  }

  private want(board: string) {
    if (this.disposed || this.busy.has(board) || this.queue.includes(board)) return;
    this.queue.push(board);
    queueMicrotask(() => this.pump());
  }

  private pump() {
    while (!this.disposed && this.busy.size < MAX_RENDERS && this.queue.length) {
      const board = this.queue.shift()!;
      this.busy.add(board);
      void this.render(board).finally(() => {
        this.busy.delete(board);
        this.pump();
      });
    }
  }

  private async render(board: string) {
    const stamp = this.stamp(board);
    const doc = this.deps.readers.doc(board);
    if (!stamp || !doc) return;
    const t0 = performance.now();
    try {
      const rows = await readerRows(doc, this.deps);
      const pictures = await this.deps.draw(doc, rows, SIZES);
      this.entries.set(board, { stamp, pictures });
    } catch (e) {
      console.error("miniature", e);
      this.entries.set(board, { stamp, pictures: this.entries.get(board)?.pictures ?? [] });
    }
    this.lastMs = performance.now() - t0;
    if (!this.disposed) this.changed();
  }
}

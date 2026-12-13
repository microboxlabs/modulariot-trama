import { prepError } from "../../prep/transport";
import type { PrepError, RowsColumn, RowsPage } from "../../prep/types";

export const PAGE = 200;
/** Rows kept in memory; pages farthest from what is shown go first. */
export const KEEP = 3000;

type Row = Record<string, unknown>;

/** The rows of one tab of a sheet, asked for in pages as the person scrolls. */
export class RowsModel {
  columns: RowsColumn[] | null = null;
  total: number | null = null;
  error: PrepError | null = null;
  version = 0;
  private readonly pages = new Map<number, Row[]>();
  private readonly asking = new Set<number>();
  private readonly listeners = new Set<() => void>();
  private window = { from: 0, to: 0 };
  private gone = false;

  constructor(
    private readonly fetch: (offset: number, limit: number) => Promise<RowsPage>,
    private readonly size = PAGE,
  ) {}

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  dispose() {
    this.gone = true;
    this.listeners.clear();
  }

  private changed() {
    this.version++;
    this.listeners.forEach((fn) => fn());
  }

  /** Asks for the pages of rows `from` to `to` (exclusive) that are not loaded or asked for yet. */
  show(from: number, to: number) {
    this.window = { from, to };
    const last = this.total === null ? 0 : Math.max(0, Math.ceil(this.total / this.size) - 1);
    const first = Math.floor(Math.max(0, from) / this.size);
    const end = this.total === null ? first : Math.min(last, Math.floor(Math.max(from, to - 1) / this.size));
    for (let p = first; p <= end; p++) void this.load(p);
  }

  private async load(page: number) {
    if (this.pages.has(page) || this.asking.has(page) || this.gone) return;
    this.asking.add(page);
    try {
      const r = await this.fetch(page * this.size, this.size);
      if (this.gone) return;
      this.columns = r.columns;
      this.total = r.total;
      this.pages.set(page, r.rows);
      this.error = null;
      this.evict();
      this.changed();
      this.show(this.window.from, this.window.to);
    } catch (e) {
      if (this.gone) return;
      this.error = prepError(e);
      this.changed();
    } finally {
      this.asking.delete(page);
    }
  }

  private evict() {
    const keep = Math.max(1, Math.floor(KEEP / this.size));
    if (this.pages.size <= keep) return;
    const mid = (this.window.from + this.window.to) / 2 / this.size;
    const far = [...this.pages.keys()].sort((a, b) => Math.abs(b - mid) - Math.abs(a - mid));
    for (const p of far.slice(0, this.pages.size - keep)) this.pages.delete(p);
  }

  row(i: number): Row | undefined {
    return this.pages.get(Math.floor(i / this.size))?.[i % this.size];
  }

  /** The loaded rows, in order, for widths and local profiles. */
  loaded(): Row[] {
    return [...this.pages.keys()].sort((a, b) => a - b).flatMap((p) => this.pages.get(p)!);
  }

  get count(): number {
    let n = 0;
    for (const rows of this.pages.values()) n += rows.length;
    return n;
  }
}

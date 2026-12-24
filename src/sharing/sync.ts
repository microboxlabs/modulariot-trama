// While a shared board is open here, its queries in `desktopQueries` send the rows this computer reads to the
// sharing server. A query edited since the publish sends nothing until the board is published again. The queries
// to send are read again every minute and when the server leaves sent rows out, because they change when a runner
// connects or goes offline.
import { queryKey, type BoardDoc, type BoardQuery } from "../board/document";
import type { QueryState } from "../live/client";
import { ShareError, type SharingApi } from "./api";
import { fitData, type BoardData } from "./snapshot";

export interface SyncOptions {
  api: Pick<SharingApi, "putData">;
  shareId: string;
  /** The published queries whose rows this computer sends, by id. */
  published: Record<string, BoardQuery>;
  /** Reads `published` again. */
  reload: () => Promise<Record<string, BoardQuery>>;
  live: { subscribe: (fn: () => void) => () => void; state: (queryId: string) => QueryState | undefined };
  doc: () => BoardDoc | null;
  /** The shortest time between two sends: the plan's refresh floor. */
  everyMs: number;
  now?: () => number;
}

const RELOAD_MS = 60_000;

/** A reader of the queries of the share's current version whose rows this computer sends, by id. It fetches the board again only for a new version. */
export function desktopQueries(api: Pick<SharingApi, "detail" | "publishedBoard">, shareId: string): () => Promise<Record<string, BoardQuery>> {
  let board: { version: number; doc: BoardDoc } | undefined;
  return async () => {
    const detail = await api.detail(shareId);
    if (board?.version !== detail.version) board = { version: detail.version, doc: await api.publishedBoard(shareId) };
    const { queries } = board.doc;
    return Object.fromEntries(detail.desktopQueries.flatMap((id) => (queries[id] ? [[id, queries[id]]] : [])));
  };
}

export class ShareSync {
  private readonly sent = new Map<string, string>();
  private published: Record<string, BoardQuery>;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private reloadTimer: ReturnType<typeof setInterval> | undefined;
  private reloads = 0;
  private last = -Infinity;
  private off: () => void = () => {};
  private stopped = true;

  constructor(private readonly o: SyncOptions) {
    this.published = o.published;
  }

  start() {
    this.stopped = false;
    this.off = this.o.live.subscribe(() => this.schedule());
    this.reloadTimer = setInterval(() => this.reload(), RELOAD_MS);
    this.schedule();
  }

  stop() {
    this.stopped = true;
    this.off();
    clearTimeout(this.timer);
    clearInterval(this.reloadTimer);
    this.timer = undefined;
  }

  /** Rows to send: published queries unchanged here whose reading is newer than the last one sent. */
  pending(): BoardData {
    const doc = this.o.doc();
    const out: BoardData = {};
    if (!doc) return out;
    for (const [id, published] of Object.entries(this.published)) {
      const q = doc.queries[id];
      if (!q || queryKey(q) !== queryKey(published)) continue;
      const r = this.o.live.state(id)?.reading;
      if (r && this.sent.get(id) !== r.at) out[id] = r;
    }
    return out;
  }

  private now() {
    return (this.o.now ?? Date.now)();
  }

  private schedule() {
    if (this.stopped || this.timer) return;
    const wait = Math.max(0, this.last + this.o.everyMs - this.now());
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, wait);
  }

  /** Sends what is pending; true when something was sent. */
  async flush(): Promise<boolean> {
    const data = fitData(this.pending());
    if (this.stopped || !Object.keys(data).length) return false;
    this.last = this.now();
    try {
      const stored = new Set(await this.o.api.putData(this.o.shareId, data));
      for (const [id, r] of Object.entries(data)) if (stored.has(id)) this.sent.set(id, r.at);
      if (Object.keys(data).some((id) => !stored.has(id))) this.reload();
      return true;
    } catch (e) {
      if (e instanceof ShareError && [401, 403, 404].includes(e.status)) this.stop();
      else this.schedule();
      return false;
    }
  }

  /** Reads the queries to send again. Only the latest read counts; a failed read keeps the queries as they were. */
  reload() {
    const n = ++this.reloads;
    this.o.reload().then(
      (published) => {
        if (n !== this.reloads) return;
        this.published = published;
        this.schedule();
      },
      () => {},
    );
  }
}

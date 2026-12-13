// The project's published tables and the boards whose queries on the project connection read them.
import { isQueryNode, PROJECT_SCOPED, type BoardDoc, type BoardQuery, type BoardSummary } from "../board/document";
import type { Manifest, Quality } from "./types";

/** Identifiers a SQL text names, in lower case: words and double-quoted names, outside comments and string literals. */
export function sqlIdentifiers(text: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < text.length; ) {
    const [end, name] = sqlToken(text, i);
    if (name) out.add(name.toLowerCase());
    i = end;
  }
  return out;
}

const WORD = /[A-Za-z_][A-Za-z0-9_$]*/y;

/** The end of the token at `i` and the identifier it names, if any. */
function sqlToken(text: string, i: number): [number, string?] {
  const two = text.slice(i, i + 2);
  if (two === "--") return [past(text, "\n", i + 2, 0)];
  if (two === "/*") return [past(text, "*/", i + 2, 2)];
  if (two === "$$") return [past(text, "$$", i + 2, 2)];
  if (text[i] === "'") return [quoted(text, i)[0]];
  if (text[i] === '"') {
    const [end, inner] = quoted(text, i);
    return [end, inner.replaceAll('""', '"')];
  }
  WORD.lastIndex = i;
  const word = WORD.exec(text)?.[0];
  return word ? [i + word.length, word] : [i + 1];
}

function past(text: string, close: string, from: number, keep: number): number {
  const at = text.indexOf(close, from);
  return at < 0 ? text.length : at + keep;
}

/** The end of the quoted text at `i` and what it holds; a doubled quote stays inside. */
function quoted(text: string, i: number): [number, string] {
  const q = text[i];
  let j = i + 1;
  while (j < text.length) {
    if (text[j] !== q) j++;
    else if (text[j + 1] === q) j += 2;
    else return [j + 1, text.slice(i + 1, j)];
  }
  return [j, text.slice(i + 1)];
}

/** The queries of query nodes on the project connection. */
export function projectQueries(doc: BoardDoc): BoardQuery[] {
  const ids = new Set(Object.values(doc.nodes).flatMap((n) => (isQueryNode(n) ? [n.queryId] : [])));
  return [...ids].map((id) => doc.queries[id]).filter((q): q is BoardQuery => q?.connectionId === PROJECT_SCOPED && q.kind === "SQL");
}

/** Names of the tables in `tables` that query `q` reads. */
export const tablesOf = (q: BoardQuery, tables: ReadonlySet<string>): string[] => [...sqlIdentifiers(q.statement ?? "")].filter((id) => tables.has(id));

type Incomplete = "example" | "sample" | undefined;

/** The least complete of `qualities`: example, then sample; undefined when all are complete. */
export function worstQuality(qualities: Iterable<Quality | undefined>): Incomplete {
  let worst: Incomplete;
  for (const q of qualities) {
    if (q === "example") return q;
    if (q === "sample") worst = q;
  }
  return worst;
}

export interface Reader {
  id: string;
  title: string;
}

/** Holds the project's boards and published tables; tells which boards read a table. */
export class TableReaders {
  private readonly docs = new Map<string, BoardDoc>();
  private tables = new Map<string, Manifest>();
  private memo = new Map<string, Reader[]>();
  private order: string[] = [];
  private syncing = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  /** Bumped on every change, so a renderer can tell when to ask again. */
  version = 0;

  constructor(private readonly load: (id: string) => Promise<BoardDoc>) {}

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private changed() {
    this.version++;
    this.memo = new Map();
    this.listeners.forEach((fn) => fn());
  }

  /** The board list as storage gives it: boards added or saved since are read again, removed ones dropped. */
  sync(list: readonly BoardSummary[]): Promise<void> {
    this.syncing = this.syncing.then(() => this.read(list));
    return this.syncing;
  }

  private async read(list: readonly BoardSummary[]) {
    const ids = new Set(list.map((b) => b.id));
    let dirty = false;
    for (const id of this.docs.keys()) {
      if (!ids.has(id)) {
        this.docs.delete(id);
        dirty = true;
      }
    }
    const stale = list.filter((b) => {
      const d = this.docs.get(b.id);
      return d?.updatedAt !== b.updatedAt || (d.archivedAt ?? "") !== (b.archivedAt ?? "");
    });
    const loaded = await Promise.all(stale.map((b) => this.load(b.id).then((d) => ({ ...d, archivedAt: b.archivedAt }), () => null)));
    for (const d of loaded) {
      if (!d) continue;
      if (!d.archivedAt) delete d.archivedAt;
      this.docs.set(d.id, d);
      dirty = true;
    }
    const order = list.map((b) => b.id);
    if (order.join("\n") !== this.order.join("\n")) {
      this.order = order;
      dirty = true;
    }
    if (dirty) this.changed();
  }

  /** The project's published tables, as the engine lists them. */
  setTables(list: readonly Manifest[]) {
    this.tables = new Map(list.map((t) => [t.name, t]));
    this.changed();
  }

  /** Names of the published tables that board `id` publishes. */
  publishedBy(id: string): string[] {
    return [...this.tables.values()].filter((t) => t.board === id).map((t) => t.name);
  }

  doc(id: string): BoardDoc | undefined {
    return this.docs.get(id);
  }

  /** Boards that are not archived and have a query on the project connection that reads published table `name`, in list order. */
  readers(name: string): Reader[] {
    let hit = this.memo.get(name);
    if (hit) return hit;
    hit = [];
    if (this.tables.has(name)) {
      const only = new Set([name]);
      for (const id of this.order) {
        const d = this.docs.get(id);
        if (d && !d.archivedAt && projectQueries(d).some((q) => tablesOf(q, only).length)) hit.push({ id, title: d.title });
      }
    }
    this.memo.set(name, hit);
    return hit;
  }

  /** The quality of query `q`'s reading: the least complete of the published tables it reads. */
  qualityOf(q: BoardQuery): "example" | "sample" | undefined {
    return worstQuality(tablesOf(q, new Set(this.tables.keys())).map((t) => this.tables.get(t)?.quality));
  }

  /** The least complete reading of board `id`'s project queries. */
  boardQuality(id: string): "example" | "sample" | undefined {
    const d = this.docs.get(id);
    return d ? worstQuality(projectQueries(d).map((q) => this.qualityOf(q))) : undefined;
  }
}

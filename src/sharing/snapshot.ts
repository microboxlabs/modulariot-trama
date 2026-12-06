// The rows a shared board carries: what this computer last read for each query, within the server's size limit.
import { isQueryNode, type BoardDoc, type BoardQuery } from "../board/document";
import type { QueryState } from "../live/client";
import type { Reading } from "../live/data";
import { LIMITS } from "./contract";

export type BoardData = Record<string, Reading>;

/** The last reading of every query a query node holds; queries never read are left out. */
export async function boardData(doc: BoardDoc, read: (q: BoardQuery) => Promise<QueryState | null>): Promise<BoardData> {
  const ids = new Set(Object.values(doc.nodes).flatMap((n) => (isQueryNode(n) && doc.queries[n.queryId] ? [n.queryId] : [])));
  const states = await Promise.all([...ids].map(async (id) => [id, await read(doc.queries[id]).catch(() => null)] as const));
  const out: BoardData = {};
  for (const [id, state] of states) if (state?.reading) out[id] = { ...state.reading, at: state.readingAt ?? state.reading.at };
  return out;
}

const bytes = (r: Reading) => new TextEncoder().encode(JSON.stringify(r)).length;

/** `data` within `budget` bytes: the largest readings lose their last rows first, and say they were cut. */
export function fitData(data: BoardData, budget: number = LIMITS.maxDataBytes - 64 * 1024): BoardData {
  const out: BoardData = { ...data };
  const size = new Map(Object.entries(out).map(([id, r]) => [id, bytes(r)]));
  let total = [...size.values()].reduce((a, b) => a + b, 0);
  while (total > budget) {
    const entries = [...size.entries()];
    const [id, largest] = entries.reduce((a, b) => (b[1] > a[1] ? b : a), entries[0]);
    const r = out[id];
    total -= largest;
    if (r.rows.length <= 1) {
      delete out[id];
      size.delete(id);
      continue;
    }
    out[id] = { ...r, rows: r.rows.slice(0, Math.floor(r.rows.length / 2)), truncated: true };
    const next = bytes(out[id]);
    size.set(id, next);
    total += next;
  }
  return out;
}

const DAY = new Intl.DateTimeFormat("es", { day: "numeric", month: "short" });
const DAY_YEAR = new Intl.DateTimeFormat("es", { day: "numeric", month: "short", year: "numeric" });
const TIME = new Intl.DateTimeFormat("es", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** "Datos del 5 dic, 14:32": when the rows a reader sees were read, with the year when it is not this one. */
export function readAtText(iso: string, now = new Date()): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "Datos sin fecha";
  const day = (at.getFullYear() === now.getFullYear() ? DAY : DAY_YEAR).format(at).replaceAll(".", "");
  return `Datos del ${day}, ${TIME.format(at)}`;
}

import type { BoardView } from "../../board/view";

export type SheetTab = "result" | "in" | "out" | "checks" | "how";

/** What an open sheet shows: its tab, and on Resultado the failing rows of one check. */
export interface SheetView {
  tab: SheetTab;
  check: number | null;
}

const views = new Map<string, SheetView>();
const listeners = new Set<() => void>();
let version = 0;

export const sheetVersion = () => version;

export function subscribeSheets(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const sheetView = (id: string): SheetView | undefined => views.get(id);

export function setSheetView(id: string, v: SheetView) {
  views.set(id, v);
  version++;
  listeners.forEach((fn) => fn());
}

/** Opens a prep node as a sheet on `tab`. */
export function openSheet(view: BoardView, id: string, tab: SheetTab) {
  setSheetView(id, { tab, check: null });
  view.toggleQuery(id, true);
}

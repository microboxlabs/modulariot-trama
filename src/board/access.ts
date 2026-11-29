/** "view" keeps reading and navigating a board; a shared read-only viewer would always pass "view". */
export type BoardMode = "edit" | "view";

export type BoardAction =
  | "select"
  | "navigate"
  | "interact"
  | "expand"
  | "refresh"
  | "copy"
  | "move"
  | "resize"
  | "connect"
  | "delete"
  | "add"
  | "paste"
  | "editText"
  | "editQuery"
  | "editView"
  | "attach"
  | "undo";

const IN_VIEW: ReadonlySet<BoardAction> = new Set(["select", "navigate", "interact", "expand", "refresh", "copy"]);

export const can = (mode: BoardMode, action: BoardAction): boolean => mode === "edit" || IN_VIEW.has(action);

export interface KeyPress {
  key: string;
  code?: string;
  mod: boolean;
  shift?: boolean;
}

/** The action a board key stands for, or null when the board does not handle it. */
export function keyAction(e: KeyPress): BoardAction | null {
  const key = e.key.toLowerCase();
  if (e.code === "Space") return "navigate";
  if (key === "escape") return "select";
  if (key === "backspace" || key === "delete") return "delete";
  if (key.startsWith("arrow")) return "move";
  if (!e.mod) return null;
  if (key === "l" && e.shift) return "attach";
  if (key === "a") return "select";
  if (key === "c") return "copy";
  if (key === "v") return "paste";
  if (key === "d") return "add";
  if (key === "i") return "add";
  if (key === "z" || key === "y") return "undo";
  if (key === "0" || key === "=" || key === "+" || key === "-") return "navigate";
  return null;
}

/** Menu entries the mode allows, without leading, trailing or doubled separators. */
export function allowedEntries<T extends object>(mode: BoardMode, entries: readonly (T & { needs?: BoardAction } | "sep")[]): (T | "sep")[] {
  const out: (T | "sep")[] = [];
  for (const e of entries) {
    if (e === "sep") {
      if (out.length && out.at(-1) !== "sep") out.push(e);
    } else if (!e.needs || can(mode, e.needs)) {
      out.push(e);
    }
  }
  while (out.at(-1) === "sep") out.pop();
  return out;
}

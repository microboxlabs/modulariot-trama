import { applyPatches, enablePatches, produceWithPatches, type Patch } from "immer";
import type { BoardDoc } from "./document";
import { pruneLayers } from "./query";

enablePatches();

/** Who made a change, when it was not the person at the keyboard. */
export interface Origin {
  agent: string;
  summary: string;
}

interface Change {
  patches: Patch[];
  inverse: Patch[];
  origin?: Origin;
}

type Listener = () => void;

/**
 * Every edit to a board goes through `edit`, which records the change as
 * patches and drops map layer configs whose edge is gone. Undo, autosave and (later) the agent and the server all consume
 * those same patches.
 */
export class BoardStore {
  private doc: BoardDoc;
  private undoStack: Change[] = [];
  private redoStack: Change[] = [];
  private listeners = new Set<Listener>();
  private editsPaused = false;
  private guard: ((before: BoardDoc, after: BoardDoc) => boolean) | null = null;

  constructor(doc: BoardDoc) {
    this.doc = doc;
  }

  /** `allow` false drops the edit; undo and redo are not checked. */
  setGuard(allow: ((before: BoardDoc, after: BoardDoc) => boolean) | null) {
    this.guard = allow;
  }

  get = (): BoardDoc => this.doc;

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  pauseEdits(): () => void {
    this.editsPaused = true;
    return () => { this.editsPaused = false; };
  }

  setArchivedAt(archivedAt: string | null) {
    if ((this.doc.archivedAt ?? null) === archivedAt) return;
    const next = { ...this.doc };
    if (archivedAt === null) delete next.archivedAt;
    else next.archivedAt = archivedAt;
    this.doc = next;
    this.emit();
  }

  edit(recipe: (draft: BoardDoc) => void, origin?: Origin): Patch[] {
    if (this.editsPaused) return [];
    const [next, patches, inverse] = produceWithPatches(this.doc, (d) => {
      recipe(d);
      pruneLayers(d);
    });
    if (patches.length === 0) return patches;
    if (this.guard && !this.guard(this.doc, next)) return [];
    this.doc = next;
    this.undoStack.push({ patches, inverse, origin });
    this.redoStack = [];
    this.emit();
    return patches;
  }

  undo(): boolean {
    if (this.editsPaused) return false;
    const change = this.undoStack.pop();
    if (!change) return false;
    this.doc = applyPatches(this.doc, change.inverse);
    this.redoStack.push(change);
    this.emit();
    return true;
  }

  redo(): boolean {
    if (this.editsPaused) return false;
    const change = this.redoStack.pop();
    if (!change) return false;
    this.doc = applyPatches(this.doc, change.patches);
    this.undoStack.push(change);
    this.emit();
    return true;
  }

  /** Origin of the change `undo` would revert; undefined for the person's own edits. */
  peekUndo(): Origin | undefined {
    return this.undoStack[this.undoStack.length - 1]?.origin;
  }

  peekRedo(): Origin | undefined {
    return this.redoStack[this.redoStack.length - 1]?.origin;
  }

  get canUndo() {
    return this.undoStack.length > 0;
  }

  get canRedo() {
    return this.redoStack.length > 0;
  }

  private emit() {
    for (const fn of this.listeners) fn();
  }
}

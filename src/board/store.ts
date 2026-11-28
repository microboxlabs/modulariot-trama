import { applyPatches, enablePatches, produceWithPatches, type Patch } from "immer";
import type { BoardDoc } from "./document";

enablePatches();

interface Change {
  patches: Patch[];
  inverse: Patch[];
}

type Listener = () => void;

/**
 * Every edit to a board goes through `edit`, which records the change as
 * patches. Undo, autosave and (later) the agent and the server all consume
 * those same patches.
 */
export class BoardStore {
  private doc: BoardDoc;
  private undoStack: Change[] = [];
  private redoStack: Change[] = [];
  private listeners = new Set<Listener>();

  constructor(doc: BoardDoc) {
    this.doc = doc;
  }

  get = (): BoardDoc => this.doc;

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  edit(recipe: (draft: BoardDoc) => void): Patch[] {
    const [next, patches, inverse] = produceWithPatches(this.doc, recipe);
    if (patches.length === 0) return patches;
    this.doc = next;
    this.undoStack.push({ patches, inverse });
    this.redoStack = [];
    this.emit();
    return patches;
  }

  undo(): boolean {
    const change = this.undoStack.pop();
    if (!change) return false;
    this.doc = applyPatches(this.doc, change.inverse);
    this.redoStack.push(change);
    this.emit();
    return true;
  }

  redo(): boolean {
    const change = this.redoStack.pop();
    if (!change) return false;
    this.doc = applyPatches(this.doc, change.patches);
    this.undoStack.push(change);
    this.emit();
    return true;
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

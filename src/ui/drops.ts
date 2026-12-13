/** A file dropped on the desktop window, read later by token. */
export interface DroppedFile {
  token: string;
  name: string;
  size: number;
  image: boolean;
}

/** Payload of `attachments-dropped`: the files and the drop point in CSS pixels of the webview. */
export interface DropEvent {
  x: number;
  y: number;
  files: DroppedFile[];
}

/** Payload of `file-drag`; `data` is true when any dragged file is a data file a source can load. */
export interface FileDrag {
  phase: "enter" | "over" | "leave";
  x: number;
  y: number;
  data: boolean;
}

type Claim = (files: DroppedFile[]) => void;
let claim: Claim | null = null;

/** While a note is edited, files dropped on the window go to it instead of the composer. */
export function claimDrops(fn: Claim): () => void {
  claim = fn;
  return () => {
    if (claim === fn) claim = null;
  };
}

export const dropClaim = () => claim;

type CanvasClaim = (e: DropEvent) => DroppedFile[];
let canvasClaim: CanvasClaim | null = null;

/** The board takes the data files dropped on it; `fn` returns the files it leaves to the composer. */
export function claimCanvasDrops(fn: CanvasClaim): () => void {
  canvasClaim = fn;
  return () => {
    if (canvasClaim === fn) canvasClaim = null;
  };
}

export const canvasDropClaim = () => canvasClaim;

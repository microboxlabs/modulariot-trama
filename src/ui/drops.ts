/** A file dropped on the desktop window, read later by token. */
export interface DroppedFile {
  token: string;
  name: string;
  size: number;
  image: boolean;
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

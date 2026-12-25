import { useMemo, useRef, useState } from "react";
import type { RecipesState } from "./state";

/** Whether the recipe dialog is shown, and its state while Conexiones covers it. */
export function useRecipesDialog() {
  const [shown, setShown] = useState(false);
  const saved = useRef<RecipesState | null>(null);
  const suspended = useRef(false);
  const actions = useMemo(() => ({
    open: () => {
      saved.current = null;
      suspended.current = false;
      setShown(true);
    },
    close: () => {
      saved.current = null;
      suspended.current = false;
      setShown(false);
    },
    /** Hides the dialog and keeps its state; two dialogs cannot be open at once. */
    suspend: () => {
      suspended.current = true;
      setShown(false);
    },
    resume: () => {
      if (!suspended.current) return;
      suspended.current = false;
      setShown(true);
    },
  }), []);
  return { shown, saved, ...actions };
}

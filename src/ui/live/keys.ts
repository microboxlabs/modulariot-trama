const MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

/** Opens the component palette: Cmd I on macOS, Ctrl I elsewhere. */
export const PALETTE_KEYS = MAC ? "⌘I" : "Ctrl I";

export const isPaletteKey = (e: KeyboardEvent) => (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "i";

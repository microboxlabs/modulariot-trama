const MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

/** Opens the component palette: Cmd I on macOS, Ctrl I elsewhere. */
export const PALETTE_KEYS = MAC ? "⌘I" : "Ctrl I";

export const isPaletteKey = (e: KeyboardEvent) => (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "i";

/** Adds the selected nodes to the conversation: Shift Cmd L on macOS, Ctrl Shift L elsewhere. */
export const ATTACH_KEYS = MAC ? "⇧⌘L" : "Ctrl+Mayús+L";

export const isAttachKey = (e: KeyboardEvent) => (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "l";

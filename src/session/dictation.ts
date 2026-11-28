import { isDesktop } from "../storage/storage";

/** What the shell emits on "dictation"; see src-tauri/src/dictation.rs `Emit`. */
export type DictationEvent =
  | { state: "asking"; run: number }
  | { state: "listening"; run: number; locale: string }
  | { state: "text"; run: number; text: string; done: boolean }
  | { state: "stopped"; run: number }
  | { state: "error"; run: number; problem: DictationProblem };

export interface DictationProblem {
  code: string;
  message: string;
  /** System Settings pane that fixes it: "microphone" or "speech". */
  settings: "microphone" | "speech" | null;
}

export type DictationState =
  | { phase: "off" }
  | { phase: "starting" }
  | { phase: "listening"; locale: string }
  | { phase: "error"; problem: DictationProblem };

export function reduceDictation(s: DictationState, e: DictationEvent): DictationState {
  switch (e.state) {
    case "asking":
      return { phase: "starting" };
    case "listening":
      return { phase: "listening", locale: e.locale };
    case "text":
      return e.done ? { phase: "off" } : s.phase === "listening" ? s : { phase: "listening", locale: "" };
    case "stopped":
      return { phase: "off" };
    case "error":
      return { phase: "error", problem: e.problem };
  }
}

/** The draft while dictating: what was typed before, then the recognised text. */
export function joinDictated(before: string, text: string): string {
  if (!text) return before;
  if (!before) return text;
  return /\s$/.test(before) ? before + text : `${before} ${text}`;
}

/** On-device dictation is only in the macOS desktop build. */
export const dictationAvailable = () => isDesktop() && /Mac/.test(navigator.platform);

const invoke = async <T>(cmd: string, args?: Record<string, unknown>) =>
  (await import("@tauri-apps/api/core")).invoke<T>(cmd, args);

export const dictation = {
  start: () => invoke<number>("dictation_start"),
  stop: () => invoke<void>("dictation_stop"),
  openSettings: (pane: string) => invoke<void>("dictation_settings", { pane }),
  async listen(fn: (e: DictationEvent) => void) {
    const { listen } = await import("@tauri-apps/api/event");
    return listen<DictationEvent>("dictation", (e) => fn(e.payload));
  },
};

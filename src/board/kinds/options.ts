import type { OptionDef } from "./types";

/** A choice option of the view dialog from `[value, label]` pairs. */
export const choice = (id: string, label: string, choices: [value: string, label: string][]): OptionDef => ({
  id,
  label,
  type: "choice",
  choices: choices.map(([value, text]) => ({ value, label: text })),
});

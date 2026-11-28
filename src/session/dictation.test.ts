import { describe, expect, it } from "vitest";
import { joinDictated, reduceDictation, type DictationState } from "./dictation";

describe("dictation", () => {
  it("follows the shell's events", () => {
    let s: DictationState = { phase: "off" };
    s = reduceDictation(s, { state: "asking", run: 1 });
    expect(s.phase).toBe("starting");
    s = reduceDictation(s, { state: "listening", run: 1, locale: "es-CL" });
    expect(s).toEqual({ phase: "listening", locale: "es-CL" });
    s = reduceDictation(s, { state: "text", run: 1, text: "hola", done: false });
    expect(s).toEqual({ phase: "listening", locale: "es-CL" });
    s = reduceDictation(s, { state: "text", run: 1, text: "hola mundo", done: true });
    expect(s.phase).toBe("off");
    const problem = { code: "mic-denied", message: "x", settings: "microphone" as const };
    expect(reduceDictation(s, { state: "error", run: 2, problem })).toEqual({ phase: "error", problem });
  });

  it("appends recognised text after what was typed", () => {
    expect(joinDictated("", "hola")).toBe("hola");
    expect(joinDictated("Resume", "las ventas")).toBe("Resume las ventas");
    expect(joinDictated("Resume\n", "las ventas")).toBe("Resume\nlas ventas");
    expect(joinDictated("Resume", "")).toBe("Resume");
  });
});

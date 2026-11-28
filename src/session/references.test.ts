import { describe, expect, it } from "vitest";
import { MODELS, modelSupport } from "./models";
import { attachSupport, withAttachments } from "./references";

const files = [
  { path: "adjuntos/2026-11-28/ventas Q4.csv", image: false },
  { path: "adjuntos/2026-11-28/grafico.png", image: true },
];

describe("withAttachments", () => {
  it("references files with @ and images by path for Claude Code", () => {
    const { prompt, startImages } = withAttachments("claude-code", "Resume esto", files, true);
    expect(prompt).toContain("- archivo: @adjuntos/2026-11-28/ventas\\ Q4.csv");
    expect(prompt).toContain("- imagen: ./adjuntos/2026-11-28/grafico.png");
    expect(prompt.startsWith("Resume esto\n\nAdjuntos")).toBe(true);
    expect(startImages).toEqual([]);
  });

  it("passes images on the start flag for Codex and Copilot only when the session starts", () => {
    expect(withAttachments("codex", "x", files, true).startImages).toEqual(["adjuntos/2026-11-28/grafico.png"]);
    expect(withAttachments("copilot", "x", files, true).startImages).toEqual(["adjuntos/2026-11-28/grafico.png"]);
    expect(withAttachments("codex", "x", files, false).startImages).toEqual([]);
  });

  it("leaves the prompt alone without attachments and refuses apps that cannot take files", () => {
    expect(withAttachments("gemini", "hola", [], true)).toEqual({ prompt: "hola", startImages: [] });
    expect(attachSupport("claude-desktop").ok).toBe(false);
    expect(attachSupport("claude-code").ok).toBe(true);
  });
});

describe("model table", () => {
  it("starts every list with the CLI's own default and hides apps without documented models", () => {
    for (const support of Object.values(MODELS)) {
      expect(support!.options[0]).toEqual({ value: null, label: "Predeterminado" });
      expect(new Set(support!.options.map((o) => o.value)).size).toBe(support!.options.length);
    }
    expect(modelSupport("grok")).toBeNull();
    expect(modelSupport("claude-desktop")).toBeNull();
    expect(MODELS["claude-code"]!.switchCommand!("sonnet")).toBe("/model sonnet");
    expect(MODELS.codex!.switchCommand).toBeNull();
  });
});

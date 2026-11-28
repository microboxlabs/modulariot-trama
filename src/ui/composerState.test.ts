import { describe, expect, it } from "vitest";
import { agentWorking, fieldHeight, primaryAction, rowControls, statusLight } from "./composerState";

describe("composer state", () => {
  it("shows only the settings the chosen app documents", () => {
    expect(rowControls("claude-code", true)).toEqual({ model: true, effort: true, permission: true });
    expect(rowControls("gemini", true)).toEqual({ model: true, effort: false, permission: true });
    expect(rowControls("grok", true)).toEqual({ model: false, effort: false, permission: false });
    expect(rowControls("copilot", true)).toEqual({ model: false, effort: true, permission: false });
    expect(rowControls("claude-desktop", true)).toEqual({ model: false, effort: false, permission: false });
    expect(rowControls("claude-code", false)).toEqual({ model: false, effort: false, permission: false });
    expect(rowControls(null, true)).toEqual({ model: false, effort: false, permission: false });
  });

  it("turns send into stop while the agent works with nothing typed", () => {
    expect(primaryAction("", false, false)).toBe("idle");
    expect(primaryAction("  ", false, true)).toBe("stop");
    expect(primaryAction("hola", false, true)).toBe("send");
    expect(primaryAction("hola", true, false)).toBe("idle");
  });

  it("only counts a turn of the chosen app as working", () => {
    expect(agentWorking({ status: "working", app: "codex", tool: null }, "codex")).toBe(true);
    expect(agentWorking({ status: "working", app: "codex", tool: null }, "claude-code")).toBe(false);
    expect(agentWorking({ status: "done", app: "codex", text: null }, "codex")).toBe(false);
    expect(agentWorking({ status: "off" }, "codex")).toBe(false);
  });

  it("names every session state", () => {
    expect(statusLight({ status: "off" })).toBeNull();
    expect(statusLight({ status: "waiting", app: "codex", reason: "permission" })).toEqual({ light: "waiting", label: "Necesita tu permiso" });
    expect(statusLight({ status: "ended", app: "codex", code: 1, crashed: true })?.light).toBe("crashed");
  });

  it("grows the field to a maximum, then scrolls", () => {
    expect(fieldHeight(0)).toBe(22);
    expect(fieldHeight(88)).toBe(88);
    expect(fieldHeight(900)).toBe(220);
  });
});

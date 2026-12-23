import { describe, expect, it } from "vitest";
import { reduce, toolLabel, type SessionEvent, type SessionState } from "./session";

const run = (events: SessionEvent[], from: SessionState = { status: "off" }) => events.reduce(reduce, from);
const hook = (event: string, extra: Record<string, unknown> = {}): SessionEvent => ({ type: "hook", hook: { event, ...extra } });

describe("session state", () => {
  it("follows a Claude Code turn from start to the final text", () => {
    expect(
      run([
        { type: "start", app: "claude-code" },
        hook("SessionStart"),
        hook("UserPromptSubmit"),
        hook("PreToolUse", { tool: "mcp__trama__board_patch" }),
      ]),
    ).toEqual({ status: "working", app: "claude-code", tool: "mcp__trama__board_patch" });
    expect(run([{ type: "start", app: "claude-code" }, hook("UserPromptSubmit"), hook("Stop", { finalText: "Listo." })])).toEqual({
      status: "done",
      app: "claude-code",
      text: "Listo.",
    });
  });

  it("waits for the person on a permission request and resumes on the next tool", () => {
    const waiting = run([{ type: "start", app: "claude-code" }, { type: "sent" }, hook("Notification", { notification: "permission" })]);
    expect(waiting).toEqual({ status: "waiting", app: "claude-code", reason: "permission" });
    expect(reduce(waiting, hook("PreToolUse", { tool: "Bash" }))).toEqual({ status: "working", app: "claude-code", tool: "Bash" });
  });

  it("keeps a finished turn when Claude later reports it is idle", () => {
    const done = run([{ type: "start", app: "claude-code" }, hook("Stop", { finalText: "x" })]);
    expect(reduce(done, hook("Notification", { notification: "idle" }))).toBe(done);
  });

  it("marks a crash with its exit code and ignores hooks afterwards", () => {
    const ended = run([{ type: "start", app: "codex" }, { type: "exit", code: 2, success: false }]);
    expect(ended).toEqual({ status: "ended", app: "codex", code: 2, crashed: true });
    expect(reduce(ended, hook("Stop"))).toBe(ended);
    expect(run([{ type: "stopped" }], ended)).toEqual({ status: "off" });
  });

  it("ignores hooks when no session is running", () => {
    const off: SessionState = { status: "off" };
    expect(reduce(off, hook("Stop"))).toBe(off);
  });

  it("labels tools in Spanish", () => {
    expect(toolLabel("mcp__trama__board_patch")).toBe("editando la pizarra");
    expect(toolLabel("mcp__trama__recipe_install")).toBe("instalando una receta");
    expect(toolLabel(null)).toBe("pensando");
    expect(toolLabel("mcp__other__thing")).toBe("usando mcp__other__thing");
  });
});

describe("interrupting and live figures", () => {
  it("returns to ready when the person stops a turn, and ignores status reports", () => {
    const working = run([{ type: "start", app: "claude-code" }, { type: "sent" }]);
    expect(reduce(working, { type: "interrupted" })).toEqual({ status: "ready", app: "claude-code" });
    expect(reduce({ status: "done", app: "codex", text: null }, { type: "interrupted" }).status).toBe("done");
    expect(reduce(working, hook("Status", { contextPercent: 40 }))).toBe(working);
  });
});

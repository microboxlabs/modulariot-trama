import { beforeEach, describe, expect, it, vi } from "vitest";
import { Session, type SessionApi } from "./session";

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  globalThis.localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  } as Storage;
});

const fakeApi = (): SessionApi => ({
  start: vi.fn(async () => 1),
  readIndex: async () => "[]",
  writeIndex: async () => {},
  write: vi.fn(async () => {}),
  resize: async () => {},
  stop: async () => {},
  external: async () => {},
});

describe("Session.start", () => {
  it("starts with the choices remembered for the app and project", async () => {
    store.set("trama:effort:p1:claude-code", "high");
    store.set("trama:permission:p1:claude-code", "plan");
    store.set("trama:model:p1:claude-code", "sonnet");
    const api = fakeApi();
    await new Session("p1", api).start("claude-code", null, "continue");
    expect(api.start).toHaveBeenCalledWith("p1", "claude-code", null, "continue", 100, 30, expect.objectContaining({ model: "sonnet", effort: "high", permission: "plan" }));
  });

  it("sends Esc to interrupt the agent", async () => {
    const api = fakeApi();
    const s = new Session("p1", api);
    await s.start("codex", "hola");
    expect(s.get().status).toBe("working");
    await s.interrupt();
    expect(api.write).toHaveBeenLastCalledWith("p1", "\x1b");
    expect(s.get()).toEqual({ status: "ready", app: "codex" });
  });
});

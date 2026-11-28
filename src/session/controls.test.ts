import { beforeEach, describe, expect, it } from "vitest";
import { APPS } from "../ai/apps";
import { EFFORT, PERMISSION, effortSupport, launchChoices, liveModeLabel, permissionSupport, readChoice, writeChoice } from "./controls";

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  globalThis.localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  } as Storage;
});

describe("effort and permission tables", () => {
  it("start every control on the CLI's own default", () => {
    for (const t of [EFFORT, PERMISSION]) {
      for (const s of Object.values(t)) {
        expect(s!.options[0].value).toBeNull();
        expect(s!.source).toMatch(/^https:\/\//);
      }
    }
  });

  it("never offer a mode that skips every permission check", () => {
    const all = Object.values(PERMISSION).flatMap((s) => s!.options.map((o) => o.value));
    for (const bad of ["bypassPermissions", "dontAsk", "yolo", "danger-full-access", "allow-all", "always-approve"]) {
      expect(all).not.toContain(bad);
    }
  });

  it("hide the controls for apps without documented settings", () => {
    expect(effortSupport("gemini")).toBeNull();
    expect(effortSupport("grok")).toBeNull();
    expect(permissionSupport("grok")).toBeNull();
    expect(permissionSupport("copilot")).toBeNull();
    expect(effortSupport("claude-desktop")).toBeNull();
    expect(effortSupport(null)).toBeNull();
    for (const a of APPS.filter((a) => a.kind !== "cli")) {
      expect(EFFORT[a.id] ?? PERMISSION[a.id]).toBeUndefined();
    }
  });

  it("switch effort mid-session with the documented commands", () => {
    expect(effortSupport("claude-code")!.switchCommand!("high")).toBe("/effort high");
    expect(effortSupport("claude-code")!.switchCommand!(null)).toBe("/effort auto");
    expect(effortSupport("codex")!.switchCommand!("low")).toBe("/model --reasoning=low");
    expect(effortSupport("codex")!.switchCommand!(null)).toBeNull();
  });

  it("names live modes reported by hooks", () => {
    expect(liveModeLabel("claude-code", "plan")).toBe("Planificar");
    expect(liveModeLabel("claude-code", "bypassPermissions")).toBe("Sin permisos");
    expect(liveModeLabel("claude-code", null)).toBeNull();
  });
});

describe("remembered choices", () => {
  it("are kept per app and project and dropped when no longer documented", () => {
    writeChoice("effort", "p1", "claude-code", "high");
    writeChoice("permission", "p1", "claude-code", "plan");
    expect(launchChoices("p1", "claude-code")).toEqual({ model: null, effort: "high", permission: "plan" });
    expect(readChoice("effort", "p2", "claude-code")).toBeNull();
    expect(readChoice("effort", "p1", "codex")).toBeNull();
    store.set("trama:permission:p1:claude-code", "bypassPermissions");
    expect(readChoice("permission", "p1", "claude-code")).toBeNull();
    writeChoice("effort", "p1", "claude-code", null);
    expect(readChoice("effort", "p1", "claude-code")).toBeNull();
  });
});

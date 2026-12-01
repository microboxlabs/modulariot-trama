import { describe, expect, it } from "vitest";
import { APPS, AiApps, appInfo, installCommand, type AppId, type AppStatus, type AppsBackend, type Prefs, type Registration } from "./apps";

function backend(registered: Partial<Record<AppId, Registration>>) {
  let reg = { ...registered };
  let prefs: Prefs = {};
  const sent: AppId[] = [];
  const status = (): AppStatus[] =>
    APPS.map((a) => ({
      id: a.id,
      installed: true,
      version: "1",
      signedIn: null,
      account: null,
      registration: reg[a.id] ?? "no",
      needsRestart: false,
    }));
  const b: AppsBackend & { setReg(r: Partial<Record<AppId, Registration>>): void; sent: AppId[]; prefs(): Prefs } = {
    simulated: true,
    detect: async () => status(),
    connect: async (id) => {
      reg = { ...reg, [id]: "yes" };
      return { status: status().find((s) => s.id === id)!, backup: null };
    },
    disconnect: async (id) => {
      reg = { ...reg, [id]: "no" };
      return { status: status().find((s) => s.id === id)!, backup: null };
    },
    send: async (id) => {
      sent.push(id);
      return { prefilled: true };
    },
    openPage: async () => {},
    readPrefs: async () => prefs,
    writePrefs: async (p) => void (prefs = { ...p }),
    reset: async () => {
      const had = (Object.keys(reg) as AppId[]).filter((id) => reg[id] === "yes" || reg[id] === "other");
      reg = {};
      prefs = {};
      return had.map((id) => ({ id, backup: null, error: null }));
    },
    setReg: (r) => void (reg = { ...reg, ...r }),
    sent,
    prefs: () => prefs,
  };
  return b;
}

describe("AiApps active app", () => {
  it("survives refreshes, sends and a second connection, and persists across restarts", async () => {
    const b = backend({ "claude-desktop": "yes", codex: "yes" });
    const apps = new AiApps(b);
    await apps.detect();
    apps.setActive("codex");

    b.setReg({ codex: "unknown" });
    await apps.detect();
    expect(apps.activeApp()).toBe("codex");

    await apps.send(apps.activeApp()!, "hola");
    expect(b.sent).toEqual(["codex"]);
    expect(apps.activeApp()).toBe("codex");

    b.setReg({ codex: "yes" });
    await apps.connect("claude-code");
    await apps.detect();
    expect(apps.activeApp()).toBe("codex");

    const restarted = new AiApps(b);
    await restarted.detect();
    expect(restarted.activeApp()).toBe("codex");
  });

  it("adopts the first connected app only when there is no choice, and clears it when that app is removed", async () => {
    const b = backend({ "claude-code": "yes", "claude-desktop": "yes" });
    const apps = new AiApps(b);
    await apps.detect();
    expect(apps.activeApp()).toBe("claude-code");
    expect(b.prefs().active).toBe("claude-code");

    await apps.disconnect("claude-code");
    expect(apps.activeApp()).toBe(null);
  });

  it("makes the first app the person connects the target when none was chosen", async () => {
    const b = backend({});
    const apps = new AiApps(b);
    await apps.detect();
    expect(apps.activeApp()).toBe(null);
    await apps.connect("gemini");
    await apps.connect("codex");
    expect(apps.activeApp()).toBe("gemini");
  });

  it("reset removes every registration and forgets the choices", async () => {
    const b = backend({ "claude-desktop": "yes", codex: "other" });
    const apps = new AiApps(b);
    await apps.detect();
    apps.setActive("claude-desktop");
    apps.setWithoutAi(true);
    const removed = await apps.reset();
    expect(removed.map((r) => r.id).sort()).toEqual(["claude-desktop", "codex"]);
    expect(apps.activeApp()).toBe(null);
    expect(apps.get().withoutAi).toBe(false);
    expect(apps.connectedApps()).toEqual([]);
  });
});

describe("install commands", () => {
  it("offers each system its own vendor command and no command that would fail", () => {
    expect(installCommand(appInfo("claude-code"), false)).toBe("curl -fsSL https://claude.ai/install.sh | bash");
    expect(installCommand(appInfo("claude-code"), true)).toBe("irm https://claude.ai/install.ps1 | iex");
    expect(installCommand(appInfo("grok"), true)).toBe("irm https://x.ai/cli/install.ps1 | iex");
    expect(installCommand(appInfo("codex"), true)).toBe("npm install -g @openai/codex");
    expect(installCommand({ ...appInfo("grok"), installWindows: undefined }, true)).toBeUndefined();
    expect(installCommand(appInfo("cursor"), true)).toBeUndefined();
    for (const app of APPS) expect(installCommand(app, true) ?? "").not.toMatch(/curl|bash|brew/);
  });
});

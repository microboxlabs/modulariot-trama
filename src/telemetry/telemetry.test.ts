import { describe, expect, it, vi } from "vitest";
import snapshot from "./events.snapshot.json";
import { connectionKind, EVENTS, MAX_EVENTS, Telemetry, type Batch } from "./telemetry";
import { setUsageEnabled } from "../platform/usage";
import type { KeyValue } from "../sharing/organizations";

function memory(): KeyValue & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, get: (k) => data.get(k) ?? null, set: (k, v) => void data.set(k, v) };
}

function setup(send: ((b: Batch, keepalive: boolean) => Promise<void>) | null = vi.fn(async () => {})) {
  const store = memory();
  const t = new Telemetry(store, send, "0.1.1 (dev)", "macos", () => Date.parse("2026-12-11T10:00:00Z"));
  return { store, t, send };
}

describe("telemetry events", () => {
  it("match trama-server's list", () => {
    expect(EVENTS).toEqual(snapshot);
  });

  it("name shipped connection types and nothing else", () => {
    expect(connectionKind("POSTGRESQL")).toBe("POSTGRESQL");
    expect(connectionKind("SQLSERVER")).toBe("other");
    expect(connectionKind("db.example.com")).toBe("other");
  });
});

describe("Telemetry", () => {
  it("sends the queue in one batch with the installation, version and platform", async () => {
    const { t, send, store } = setup();
    t.track("app_opened");
    t.track("connection_tested", { kind: "MYSQL", ok: false });
    await t.flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      {
        installation: store.get("trama:installation"),
        appVersion: "0.1.1--dev-",
        platform: "macos",
        events: [
          { name: "app_opened", at: "2026-12-11T10:00:00.000Z", props: {} },
          { name: "connection_tested", at: "2026-12-11T10:00:00.000Z", props: { kind: "MYSQL", ok: false } },
        ],
      },
      false,
    );
    await t.flush();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps nothing while the switch is off", async () => {
    const { t, send, store } = setup();
    t.track("app_opened");
    setUsageEnabled(store, false);
    t.track("board_published");
    expect(t.pending()).toBe(0);
    await t.flush();
    expect(send).not.toHaveBeenCalled();
  });

  it("does nothing without a sharing server", async () => {
    const { t, store } = setup(null);
    t.track("app_opened");
    t.firstOpen();
    expect(t.pending()).toBe(0);
    expect(store.data.size).toBe(0);
  });

  it("drops a batch that fails to send and never throws", async () => {
    const send = vi.fn(async () => {
      throw new Error("offline");
    });
    const { t } = setup(send);
    t.track("app_opened");
    await expect(t.flush(true)).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledWith(expect.anything(), true);
    expect(t.pending()).toBe(0);
  });

  it("keeps at most one batch of events", () => {
    const { t } = setup();
    for (let i = 0; i < MAX_EVENTS + 5; i++) t.track("app_error", { source: "exception" });
    expect(t.pending()).toBe(MAX_EVENTS);
  });

  it("tracks first_open and first_rows once per installation", () => {
    const { t } = setup();
    t.firstOpen();
    t.firstOpen();
    t.firstRows("SQLITE");
    t.firstRows("BIGQUERY");
    expect(t.pending()).toBe(2);
  });
});

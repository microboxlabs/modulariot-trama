import { describe, expect, it } from "vitest";
import { flagHolds, stateNames, stateOfRow } from "./rows";

const lost = { column: "signal.state", values: ["offline"], newest: "signal.last_frame_at" };
const engine = { column: "sensors.engine_status", fallback: ["engine_status"], values: ["false", "0", "off"] };
const T = "2026-11-30T11:48:00Z";

describe("state flags", () => {
  it("holds a lost signal only at the unit's newest frame", () => {
    expect(flagHolds({ "signal.state": "offline", "signal.last_frame_at": T, timestamp: "2026-11-30T11:48:00.000Z" }, lost, "timestamp")).toBe(true);
    expect(flagHolds({ "signal.state": "offline", timestamp: T }, lost, "timestamp")).toBe(true);
    expect(flagHolds({ "signal.state": "offline", "signal.last_frame_at": "2026-11-30T12:00:00Z", timestamp: T }, lost, "timestamp")).toBe(false);
    expect(flagHolds({ "signal.state": "online", timestamp: T }, lost, "timestamp")).toBe(false);
  });

  it("reads the engine from the sensor first, else engine_status", () => {
    expect(flagHolds({ "sensors.engine_status": false }, engine, null)).toBe(true);
    expect(flagHolds({ engine_status: "Off" }, engine, null)).toBe(true);
    expect(flagHolds({ "sensors.engine_status": true, engine_status: "off" }, engine, null)).toBe(false);
    expect(flagHolds({ engine_status: null }, engine, null)).toBe(false);
    expect(flagHolds({}, engine, null)).toBe(false);
  });

  it("puts lost signal before engine off, then rule labels", () => {
    const s = { time: "t", marker: { lostSignal: { ...lost, since: "x" }, engineOff: engine }, value: "c", rules: [{ min: 0, max: 1, state: "ok" as const, label: "Estable" }, { min: 1, max: null, state: "critico" as const, label: "Código negro" }] };
    expect(stateOfRow({ "signal.state": "offline", engine_status: "Off", t: T }, 0, s)).toEqual({ state: "inactivo", text: "Sin señal" });
    expect(stateOfRow({ "signal.state": "online", engine_status: "Off", t: T }, 0, s)).toEqual({ state: "inactivo", text: "Motor apagado" });
    expect(stateOfRow({ engine_status: "On" }, 0, s)).toEqual({ state: "ok", text: "Estable" });
    expect(stateNames(s)).toEqual({ ok: "Estable", aviso: "Aviso", critico: "Código negro", inactivo: "Sin señal · Motor apagado" });
  });
});

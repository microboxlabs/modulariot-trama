import { describe, expect, it } from "vitest";
import { badgeOf, clusterHeight, clusterLook, onDrop, PIN_COLORS, pinAngle, pinLook, tipOffset } from "./pin";

const deg = (r: number) => Math.round(((r * 180) / Math.PI + 360) % 360);

describe("ModularIoT pin", () => {
  it("colours and faces by speed-limit condition as the platform does", () => {
    expect(pinLook(1, false, false)).toMatchObject({ color: PIN_COLORS.happy, face: "happy", grey: false });
    expect(pinLook(2, false, false)).toMatchObject({ color: PIN_COLORS.serious, face: "serious" });
    expect(pinLook(3, false, false)).toMatchObject({ color: PIN_COLORS.serious, face: "serious" });
    expect(pinLook(4, false, false)).toMatchObject({ color: PIN_COLORS.angry, face: "angry" });
    for (const v of [null, 0, 5, -1]) expect(pinLook(v, false, false)).toMatchObject({ color: "#3B82F6", face: "happy" });
  });

  it("greys a lost signal with the disconnected face, over engine off, and keeps the speed outline", () => {
    expect(pinLook(4, true, true)).toEqual({ color: "#6B7280", line: PIN_COLORS.angry, face: "disconnected", grey: true });
    expect(pinLook(4, false, true)).toEqual({ color: "#6B7280", line: PIN_COLORS.angry, face: "angry", grey: true });
  });

  it("badges symptom conditions 1 to 4 only", () => {
    expect([0, 1, 2, 3, 4, 5, null].map(badgeOf)).toEqual([null, "observation", "compromissed", "critical_condition", "code_black", null, null]);
  });

  it("gives a cluster its highest speed and symptom conditions, never grey, growing with the count up to 70", () => {
    const c = clusterLook([{ speed: 1, condition: 0 }, { speed: 4, condition: 2 }, { speed: null, condition: 3 }]);
    expect(c).toMatchObject({ speed: 4, condition: 3, badge: "critical_condition", look: { color: PIN_COLORS.angry, grey: false } });
    expect(clusterLook([{ speed: null, condition: null }]).look.color).toBe(PIN_COLORS.happy);
    expect(clusterHeight(50, 2)).toBeCloseTo(70 * (1 + 2 / 70));
    expect(clusterHeight(50, 70)).toBe(140);
    expect(clusterHeight(50, 500)).toBe(140);
  });

  it("turns with the heading and with the map's bearing", () => {
    const k = Math.cos((33 * Math.PI) / 180);
    const northUp = ([lon, lat]: [number, number]): [number, number] => [lon * k * 1e5, -lat * 1e5];
    for (const h of [0, 45, 90, 180, 270]) expect(deg(pinAngle(northUp, [-70, -33], h))).toBe(h);
    const bearing90 = ([lon, lat]: [number, number]): [number, number] => [-lat * 1e5, -lon * k * 1e5];
    expect(deg(pinAngle(bearing90, [-70, -33], 90))).toBe(0);
    expect(deg(pinAngle(bearing90, [-70, -33], 0))).toBe(270);
    expect(deg(pinAngle(() => null, [0, 0], 30))).toBe(30);
  });

  it("puts the badge ahead of the anchor and hits only the drop", () => {
    const [x, y] = tipOffset(Math.PI / 2, 10);
    expect(x).toBeCloseTo(10);
    expect(y).toBeCloseTo(0);
    expect(onDrop({ x: 0, y: -14 }, 0, 0, 0, 50)).toBe(true);
    expect(onDrop({ x: 0, y: 14 }, 0, 0, 0, 50)).toBe(true);
    expect(onDrop({ x: 12, y: -24 }, 0, 0, 0, 50)).toBe(false);
    expect(onDrop({ x: 14, y: 0 }, 0, 0, Math.PI / 2, 50)).toBe(true);
    expect(onDrop({ x: 0, y: -26 }, 0, 0, Math.PI / 2, 50)).toBe(false);
  });
});

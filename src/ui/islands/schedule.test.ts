import { describe, expect, it } from "vitest";
import { scheduleForm, scheduleOf, scheduleText, timeZones, validTimeZone } from "./schedule";

describe("plan recipe schedule", () => {
  it("writes every N minutes, hours or days between 5 minutes and 30 days", () => {
    expect(scheduleOf({ kind: "every", amount: "6", unit: "h" })).toEqual({ schedule: { every: "6h" } });
    expect(scheduleOf({ kind: "every", amount: " 5 ", unit: "m" })).toEqual({ schedule: { every: "5m" } });
    expect(scheduleOf({ kind: "every", amount: "30", unit: "d" })).toEqual({ schedule: { every: "30d" } });
    expect(scheduleOf({ kind: "every", amount: "4", unit: "m" })).toEqual({ problem: "Elige entre 5 minutos y 30 días." });
    expect(scheduleOf({ kind: "every", amount: "31", unit: "d" })).toEqual({ problem: "Elige entre 5 minutos y 30 días." });
    expect(scheduleOf({ kind: "every", amount: "1.5", unit: "h" })).toEqual({ problem: "Escribe un número entero." });
    expect(scheduleOf({ kind: "every", amount: "", unit: "h" })).toEqual({ problem: "Escribe un número entero." });
    expect(scheduleOf({ kind: "none" })).toEqual({ schedule: null });
  });

  it("writes fixed times sorted, with the time zone", () => {
    expect(scheduleOf({ kind: "at", times: "18:00, 6:00", timeZone: "America/Santiago" })).toEqual({ schedule: { at: ["06:00", "18:00"], timeZone: "America/Santiago" } });
    expect(scheduleOf({ kind: "at", times: "  ", timeZone: "America/Santiago" })).toEqual({ problem: "Escribe al menos una hora, como 06:00." });
    expect(scheduleOf({ kind: "at", times: "06:00 24:00", timeZone: "UTC" })).toEqual({ problem: "La hora 24:00 no es válida. Escríbela como 06:00." });
    expect(scheduleOf({ kind: "at", times: "06:00, 6:00", timeZone: "UTC" })).toEqual({ problem: "Hay una hora repetida." });
    const day = Array.from({ length: 25 }, (_, i) => `${String(i % 24).padStart(2, "0")}:${i < 24 ? "00" : "30"}`).join(" ");
    expect(scheduleOf({ kind: "at", times: day, timeZone: "UTC" })).toEqual({ problem: "Puedes elegir hasta 24 horas." });
    expect(scheduleOf({ kind: "at", times: "06:00", timeZone: "Marte/Olympus" })).toEqual({ problem: "Elige una zona horaria." });
  });

  it("reads back what it wrote", () => {
    expect(scheduleForm({ every: "6h" })).toEqual({ kind: "every", amount: "6", unit: "h" });
    expect(scheduleForm({ at: ["06:00", "18:00"], timeZone: "America/Santiago" })).toEqual({ kind: "at", times: "06:00, 18:00", timeZone: "America/Santiago" });
    expect(scheduleForm(null)).toEqual({ kind: "none" });
  });

  it("says the schedule in Spanish", () => {
    expect(scheduleText({ every: "1h" })).toBe("Cada hora");
    expect(scheduleText({ every: "6h" })).toBe("Cada 6 horas");
    expect(scheduleText({ every: "30m" })).toBe("Cada 30 minutos");
    expect(scheduleText({ every: "1d" })).toBe("Cada día");
    expect(scheduleText({ at: ["18:00", "06:00"], timeZone: "America/Santiago" })).toBe("Todos los días: 06:00 y 18:00 (America/Santiago)");
    expect(scheduleText(null)).toBe("Solo a pedido");
  });

  it("lists IANA zones and keeps one the runtime does not list", () => {
    expect(validTimeZone("America/Santiago")).toBe(true);
    expect(validTimeZone("")).toBe(false);
    expect(timeZones("America/Santiago")).toContain("America/Santiago");
    expect(timeZones("Etc/GMT+3")[0]).toBe("Etc/GMT+3");
  });
});

// The schedule of a plan recipe as its editor holds it, and as the plan writes it.
import type { Schedule } from "../../platform/islands";

export type Unit = "m" | "h" | "d";

/** `times`: the hours as typed, separated by commas or spaces. */
export type ScheduleForm =
  | { kind: "every"; amount: string; unit: Unit }
  | { kind: "at"; times: string; timeZone: string }
  | { kind: "none" };

const MINUTES: Record<Unit, number> = { m: 1, h: 60, d: 1440 };
const MIN_MINUTES = 5;
const MAX_MINUTES = 30 * 1440;
export const MAX_TIMES = 24;
const EVERY = /^(\d+)([mhd])$/;
const TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;

/** This computer's IANA time zone. */
export function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function validTimeZone(zone: string): boolean {
  if (!zone) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Every IANA zone this runtime knows, with `keep` among them. */
export function timeZones(keep: string): string[] {
  const zones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  return zones.includes(keep) || !keep ? zones : [keep, ...zones];
}

export const NEW_SCHEDULE: ScheduleForm = { kind: "every", amount: "1", unit: "d" };

export const atTimes = (timeZone = localTimeZone()): ScheduleForm => ({ kind: "at", times: "06:00", timeZone });

export function scheduleForm(schedule: Schedule): ScheduleForm {
  if (!schedule) return { kind: "none" };
  if ("every" in schedule) {
    const m = EVERY.exec(schedule.every);
    return m ? { kind: "every", amount: m[1], unit: m[2] as Unit } : NEW_SCHEDULE;
  }
  return { kind: "at", times: schedule.at.join(", "), timeZone: schedule.timeZone };
}

/** The plan's schedule, or what the editor still lacks. */
export function scheduleOf(form: ScheduleForm): { schedule: Schedule } | { problem: string } {
  if (form.kind === "none") return { schedule: null };
  if (form.kind === "every") {
    const amount = Number(form.amount.trim());
    if (!/^\d+$/.test(form.amount.trim()) || amount < 1) return { problem: "Escribe un número entero." };
    const minutes = amount * MINUTES[form.unit];
    if (minutes < MIN_MINUTES || minutes > MAX_MINUTES) return { problem: "Elige entre 5 minutos y 30 días." };
    return { schedule: { every: `${amount}${form.unit}` } };
  }
  const typed = form.times.split(/[\s,;]+/).filter(Boolean);
  if (!typed.length) return { problem: "Escribe al menos una hora, como 06:00." };
  const bad = typed.find((t) => !TIME.test(t));
  if (bad !== undefined) return { problem: `La hora ${bad} no es válida. Escríbela como 06:00.` };
  const times = typed.map((t) => t.padStart(5, "0"));
  if (new Set(times).size !== times.length) return { problem: "Hay una hora repetida." };
  if (times.length > MAX_TIMES) return { problem: `Puedes elegir hasta ${MAX_TIMES} horas.` };
  if (!validTimeZone(form.timeZone)) return { problem: "Elige una zona horaria." };
  return { schedule: { at: times.toSorted((a, b) => a.localeCompare(b)), timeZone: form.timeZone } };
}

const UNIT_TEXT: Record<Unit, [string, string]> = { m: ["minuto", "minutos"], h: ["hora", "horas"], d: ["día", "días"] };
const list = new Intl.ListFormat("es", { type: "conjunction" });

export function scheduleText(schedule: Schedule): string {
  if (!schedule) return "Solo a pedido";
  if ("every" in schedule) {
    const m = EVERY.exec(schedule.every);
    if (!m) return `Cada ${schedule.every}`;
    const [one, many] = UNIT_TEXT[m[2] as Unit];
    return Number(m[1]) === 1 ? `Cada ${one}` : `Cada ${Number(m[1])} ${many}`;
  }
  const times = [...schedule.at].sort((a, b) => a.localeCompare(b));
  return `Todos los días: ${list.format(times)} (${schedule.timeZone})`;
}

import { formatLocale } from "d3-format";
import { timeDay, timeMonday, timeMonth, timeYear, utcDay, utcMonday, utcMonth, utcYear, type TimeInterval } from "d3-time";
import { timeFormatLocale } from "d3-time-format";

const NUM = formatLocale({ decimal: ",", thousands: ".", grouping: [3], currency: ["$", ""], minus: "−" });

const TIME = timeFormatLocale({
  dateTime: "%A, %e de %B de %Y, %X",
  date: "%d/%m/%Y",
  time: "%H:%M:%S",
  periods: ["AM", "PM"],
  days: ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"],
  shortDays: ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"],
  months: ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"],
  shortMonths: ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"],
});

const fixed = new Map<number, (n: number) => string>();

/** 1.234,5 with `decimals` places. */
const rounded = NUM.format(",.4~r");

/** A number at four significant digits, without trailing zeros. */
export const sig = (v: number): string => rounded(v);

export function num(v: number, decimals = 0): string {
  let f = fixed.get(decimals);
  if (!f) {
    f = NUM.format(`,.${decimals}f`);
    fixed.set(decimals, f);
  }
  return f(v);
}

const short1 = NUM.format(",.1~f");

/** 12,5 k · 3,1 M · 1,2 mil M; plain below 10.000. */
export function compact(v: number, decimals = 0): string {
  const a = Math.abs(v);
  if (a >= 1e9) return `${short1(v / 1e9)} mil M`;
  if (a >= 1e6) return `${short1(v / 1e6)} M`;
  if (a >= 1e4) return `${short1(v / 1e3)} k`;
  return num(v, a >= 100 ? 0 : decimals);
}

/** The number with its unit, if any: «$1.234» and «−$1.234» for pesos, «1 proveedor» and «2 proveedores» for counts. */
export function withUnit(text: string, unit: string): string {
  if (!unit) return text;
  if (unit === "$") return /^[−-]/.test(text) ? `${text[0]}$${text.slice(1)}` : `$${text}`;
  return `${text} ${unitFor(text, unit)}`;
}

/** A one-word plural unit in the singular when the number written is 1. */
export function unitFor(text: string, unit: string): string {
  if (!/^[−-]?1$/.test(text) || !/^[a-záéíóúñ]+s$/.test(unit)) return unit;
  if (unit === "meses") return "mes";
  if (unit.endsWith("ones")) return `${unit.slice(0, -4)}ón`;
  if (unit.endsWith("ces")) return `${unit.slice(0, -3)}z`;
  if (/[rlndj]es$/.test(unit)) return unit.slice(0, -2);
  return unit.slice(0, -1);
}

export const pct = (share: number) => `${num(share * 100, share < 0.1 ? 1 : 0)} %`;

export const hm = TIME.format("%H:%M");
export const hms = TIME.format("%H:%M:%S");
export const dayMonth = TIME.format("%e %b");
export const monthShort = TIME.format("%b");
export const dayMonthShort = TIME.format("%-d %b");
export const weekday = TIME.format("%a %e");
export const full = TIME.format("%e %b, %H:%M:%S");
export const dateTime = TIME.format("%d/%m/%Y %H:%M");
/** A date without its time: 15/06/2026. */
export const dateOnly = TIME.format("%d/%m/%Y");

/** Short label of a time bucket of `stepMs`. */
export function bucketLabel(ms: number, stepMs: number): string {
  const d = new Date(ms);
  if (stepMs >= 86_400_000) return dayMonth(d);
  if (stepMs >= 60_000 || d.getSeconds() === 0) return hm(d);
  return hms(d);
}

export type Period = "year" | "quarter" | "month" | "week" | "day";

const PERIOD: Record<Period, [string, string]> = {
  year: ["%Y", "%Y"],
  quarter: ["T%q %y", "trimestre %q de %Y"],
  month: ["%b %y", "%B de %Y"],
  week: ["%-d %b", "semana del %-d de %B de %Y"],
  day: ["%-d %b", "%-d de %B de %Y"],
};
const periodFormats = new Map<string, (d: Date) => string>();

/** Name of a calendar period that starts at `ms`: "ene 26", or "enero de 2026" when `long`; `utc` reads the date in UTC. */
export function periodLabel(ms: number, period: Period, utc: boolean, long = false): string {
  const pattern = PERIOD[period][long ? 1 : 0];
  const id = `${utc}${pattern}`;
  let f = periodFormats.get(id);
  if (!f) {
    f = (utc ? TIME.utcFormat : TIME.format)(pattern);
    periodFormats.set(id, f);
  }
  return f(new Date(ms)).trim();
}

const DAY = 86_400_000;

/** The calendar unit that names times a typical step apart, or null to name them by clock time. */
export function periodOf(times: readonly number[]): Period | null {
  const sorted = [...new Set(times)].sort((a, b) => a - b);
  const steps = sorted.slice(1).map((t, i) => t - sorted[i]).sort((a, b) => a - b);
  const step = steps.length ? steps[steps.length >> 1] : DAY;
  if (step >= 300 * DAY) return "year";
  if (step >= 85 * DAY) return "quarter";
  if (step >= 27 * DAY) return "month";
  return step >= DAY ? "day" : null;
}

/** An axis tick: compact, with only the decimals the step between `ticks` needs. */
export function tickText(v: number, ticks: readonly number[]): string {
  const step = ticks.length > 1 ? Math.abs(ticks[1] - ticks[0]) : 1;
  const top = ticks.reduce((a, t) => Math.max(a, Math.abs(t)), Math.abs(v));
  const unit = TICK_UNITS.find(([at]) => top >= at);
  if (!unit) return num(v, places(step));
  if (v === 0) return "0";
  return `${num(v / unit[1], places(step / unit[1]))} ${unit[2]}`;
}

/** Every tick of an axis takes the unit of its largest one: 0, 0,5 M, 1,0 M. Below a million the number is written whole, as finance reads 400.000 MM$. */
const TICK_UNITS: [number, number, string][] = [
  [1e9, 1e9, "mil M"],
  [1e6, 1e6, "M"],
];

/** Decimal places a step of 1, 2 or 5 times a power of ten needs. */
function places(step: number): number {
  for (let d = 0; d < 6; d++) if (Math.abs(Math.round(step * 10 ** d) - step * 10 ** d) < 1e-6) return d;
  return 6;
}

export const INTERVALS: Record<"local" | "utc", Record<Period, TimeInterval>> = {
  local: { day: timeDay, week: timeMonday, month: timeMonth, quarter: timeMonth.every(3)!, year: timeYear },
  utc: { day: utcDay, week: utcMonday, month: utcMonth, quarter: utcMonth.every(3)!, year: utcYear },
};

const LONGEST: Record<Period, number> = { day: DAY, week: 7 * DAY, month: 31 * DAY, quarter: 92 * DAY, year: 366 * DAY };

/**
 * `times` in order, plus the start of every period between them that has none, so a period without rows leaves a gap.
 * Only when each time is the start of its period, and the result is at most `cap` and four times as many.
 */
export function withGaps(times: readonly number[], unit: Period, utc: boolean, cap: number): number[] {
  const sorted = [...times].sort((a, b) => a - b);
  const most = Math.min(cap, sorted.length * 4);
  if (sorted.length < 2 || (sorted.at(-1)! - sorted[0]) / LONGEST[unit] > most) return sorted;
  const interval = INTERVALS[utc ? "utc" : "local"][unit];
  if (sorted.some((t) => interval.floor(new Date(t)).getTime() !== t)) return sorted;
  const all = interval.range(new Date(sorted[0]), new Date(sorted.at(-1)! + 1)).map((d) => d.getTime());
  return all.length > most ? sorted : all;
}

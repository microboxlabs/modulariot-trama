import { formatLocale } from "d3-format";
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

/** The number with its unit, if any. */
export const withUnit = (text: string, unit: string) => (unit ? `${text} ${unit}` : text);

export const pct = (share: number) => `${num(share * 100, share < 0.1 ? 1 : 0)} %`;

export const hm = TIME.format("%H:%M");
export const hms = TIME.format("%H:%M:%S");
export const dayMonth = TIME.format("%e %b");
export const weekday = TIME.format("%a %e");
export const full = TIME.format("%e %b, %H:%M:%S");
export const dateTime = TIME.format("%d/%m/%Y %H:%M");

/** Short label of a time bucket of `stepMs`. */
export function bucketLabel(ms: number, stepMs: number): string {
  const d = new Date(ms);
  if (stepMs >= 86_400_000) return dayMonth(d);
  if (stepMs >= 60_000 || d.getSeconds() === 0) return hm(d);
  return hms(d);
}

export type Period = "year" | "month" | "week" | "day";

const PERIOD: Record<Period, [string, string]> = {
  year: ["%Y", "%Y"],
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
  if (step >= 27 * DAY) return "month";
  return step >= DAY ? "day" : null;
}

/** An axis tick: compact, with only the decimals the step between `ticks` needs. */
export function tickText(v: number, ticks: readonly number[]): string {
  const step = ticks.length > 1 ? Math.abs(ticks[1] - ticks[0]) : 1;
  return compact(v, step < 1 ? Math.min(12, Math.ceil(-Math.log10(step))) : 0);
}

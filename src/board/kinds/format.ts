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

export type Row = Record<string, unknown>;

/** One successful run of a query, as the runtime hands it over. */
export interface Reading {
  columns: string[];
  rows: Row[];
  /** When the run finished (ISO). */
  at: string;
  rowCount: number;
  truncated: boolean;
  /** Project data only: example or sample when a table the query reads is not complete. */
  quality?: "example" | "sample";
}

export type ColumnType = "time" | "number" | "text";

export interface ColumnProfile {
  name: string;
  type: ColumnType;
  distinct: number;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;
const SHORT_OFFSET = /([+-]\d{2})(\d{2})?$/;
const NUMBER_TEXT = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

/** Numbers, and decimals that arrive as text ("12.50"). */
export function toNumber(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!NUMBER_TEXT.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Epoch ms of an ISO date or timestamp text; WebKit needs the "T" and a full offset. */
export function toTime(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  let iso: string;
  if (DATE_ONLY.test(s)) iso = `${s}T00:00:00`;
  else if (DATE_TIME.test(s)) iso = s.replace(" ", "T").replace(SHORT_OFFSET, (_, h: string, m?: string) => `${h}:${m ?? "00"}`);
  else return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

/** A date without a time of day, as connections send a DATE column: "2026-06-15". */
export const isDateOnly = (v: unknown): boolean => typeof v === "string" && DATE_ONLY.test(v.trim());

/** True when `column` has a value and every value is a date without a time of day. */
export function datesOnly(rows: readonly Row[], column: string): boolean {
  let seen = false;
  for (const row of rows) {
    const v = row[column];
    if (v === null || v === undefined || v === "") continue;
    if (!isDateOnly(v)) return false;
    seen = true;
  }
  return seen;
}

/** Decimal places written in a value, so "12.50" keeps two. */
export function decimalsOf(v: unknown): number {
  if (typeof v === "string") {
    const m = /\.(\d+)/.exec(v.trim());
    return m && NUMBER_TEXT.test(v.trim()) && !/e/i.test(v) ? Math.min(6, m[1].length) : 0;
  }
  if (typeof v === "number" && Number.isFinite(v) && !Number.isInteger(v)) {
    return Math.min(6, (String(v).split(".")[1] ?? "").length);
  }
  return 0;
}

const SAMPLE = 200;

/** A cell as text; lists and objects as JSON. */
export function cellText(v: unknown): string {
  if (v === null || v === undefined) return "";
  return typeof v === "object" ? JSON.stringify(v) : String(v as string | number | boolean);
}

/** Column types from a sample of rows: a column is temporal or numeric when most non-empty values parse. */
export function profile(r: Pick<Reading, "columns" | "rows">): ColumnProfile[] {
  const rows = r.rows.length > SAMPLE ? r.rows.slice(-SAMPLE) : r.rows;
  return r.columns.map((name) => {
    let filled = 0, times = 0, numbers = 0;
    const seen = new Set<string>();
    for (const row of rows) {
      const v = row[name];
      if (v === null || v === undefined || v === "") continue;
      filled++;
      if (seen.size <= 50) seen.add(cellText(v));
      if (toTime(v) !== null) times++;
      else if (toNumber(v) !== null) numbers++;
    }
    const most = (n: number) => filled > 0 && n / filled >= 0.8;
    let type: ColumnType = "text";
    if (most(times)) type = "time";
    else if (most(numbers)) type = "number";
    return { name, type, distinct: seen.size };
  });
}

export interface Roles {
  time?: string;
  value?: string;
  series?: string;
  key?: string;
  category?: string;
  source?: string;
  target?: string;
  parent?: string;
  state?: string;
  lat?: string;
  lon?: string;
  heading?: string;
  end?: string;
  name?: string;
  x?: string;
  y?: string;
}

const NAMES = {
  source: /^(source|src|from|origen|desde)(_|$)/i,
  target: /^(target|dst|to|destino|hasta)(_|$)/i,
  parent: /^(parent|padre|grupo|group|region|región|zona)(_|$)/i,
  state: /^(estado|state|status|condici[oó]n)(_|$)/i,
  lat: /^(lat|latitud|latitude)$/i,
  lon: /^(lon|lng|long|longitud|longitude)$/i,
  heading: /^(heading|rumbo|course|bearing|direcci[oó]n)$/i,
};

const named = (cols: ColumnProfile[], re: RegExp) => cols.find((c) => re.test(c.name))?.name;

/** Text columns for entity roles: the most varied is the key, a small set is the category, from/to names give source and target. */
function textRoles(cols: ColumnProfile[]): Roles {
  const text = cols.filter((c) => c.type === "text");
  const state = named(text, NAMES.state);
  const free = text.filter((c) => c.name !== state);
  const source = named(free, NAMES.source) ?? (free.length >= 2 ? free[0].name : undefined);
  const target = named(free, NAMES.target) ?? (free.length >= 2 ? free.find((c) => c.name !== source)?.name : undefined);
  const parent = named(free, NAMES.parent);
  const varied = [...free].sort((a, b) => b.distinct - a.distinct);
  const key = varied.find((c) => c.distinct > 1)?.name ?? varied[0]?.name;
  const category = free.filter((c) => c.name !== key && c.name !== parent && c.distinct > 1 && c.distinct <= 24).sort((a, b) => a.distinct - b.distinct)[0]?.name;
  return { key, category, source, target, parent, state };
}

/** First temporal column, first numeric column, a text column as series when times repeat, and the text roles. */
export function detectRoles(r: Pick<Reading, "columns" | "rows">): Roles {
  const cols = profile(r);
  const time = cols.find((c) => c.type === "time")?.name;
  const numbers = cols.filter((c) => c.type === "number");
  const geo = { lat: named(numbers, NAMES.lat), lon: named(numbers, NAMES.lon), heading: named(numbers, NAMES.heading) };
  const taken = new Set(Object.values(geo));
  const value = (numbers.find((c) => !taken.has(c.name)) ?? numbers[0])?.name;
  let series: string | undefined;
  if (time) {
    const stamps = new Set(r.rows.map((row) => cellText(row[time])));
    if (stamps.size < r.rows.length) series = cols.find((c) => c.type === "text" && c.distinct > 1 && c.distinct <= 12)?.name;
  }
  const plain = numbers.filter((c) => !taken.has(c.name));
  return { time, value, series, x: plain[0]?.name, y: plain[1]?.name, ...textRoles(cols), ...(geo.lat && geo.lon ? geo : {}) };
}

const numberFormats = new Map<number, Intl.NumberFormat>();

/** The number in Chilean format, with the minus sign the tables use. */
export function formatNumber(v: number, decimals: number): string {
  let f = numberFormats.get(decimals);
  if (!f) {
    f = new Intl.NumberFormat("es-CL", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    numberFormats.set(decimals, f);
  }
  return f.format(v).replace(/^-/, "−");
}

/** Short form for axes and the far view: 12,5 k, 3,1 M. */
export function formatCompact(v: number): string {
  return new Intl.NumberFormat("es", { notation: "compact", maximumFractionDigits: 1 }).format(v);
}

const timeFull = new Intl.DateTimeFormat("es", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" });

export const formatTime = (ms: number) => timeFull.format(ms);

const relative = new Intl.RelativeTimeFormat("es", { numeric: "always", style: "narrow" });

/** "hace 12 s", "hace 3 min", "hace 2 h". */
export function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return relative.format(-s, "second");
  if (s < 3600) return relative.format(-Math.round(s / 60), "minute");
  if (s < 86400) return relative.format(-Math.round(s / 3600), "hour");
  return relative.format(-Math.round(s / 86400), "day");
}

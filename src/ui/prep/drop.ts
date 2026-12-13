import { uniqueName, type SourceSpec } from "../../board/prep";
import type { DroppedFile } from "../drops";

export const DATA_EXT = new Set(["csv", "tsv", "txt", "json", "ndjson", "parquet", "xlsx", "xls", "xlsb", "ods"]);

const extOf = (name: string) => name.split(".").pop()?.toLowerCase() ?? "";
export const isDataFile = (name: string) => name.includes(".") && DATA_EXT.has(extOf(name));

const stem = (file: string) => file.replace(/\.[^.]+$/, "");

/** "viajes_marzo-2026.xlsx" → "Viajes marzo 2026". */
export function sourceTitle(file: string): string {
  const t = stem(file).replace(/[_\-.]+/g, " ").replace(/\s+/g, " ").trim();
  return t ? t[0].toUpperCase() + t.slice(1) : "Fuente";
}

/** A valid prep name from the file name, not in `taken`. */
export function sourceName(file: string, taken: ReadonlySet<string>): string {
  let base = stem(file).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);
  if (!/^[a-z]/.test(base)) base = base ? `f_${base}` : "fuente";
  return uniqueName(base, taken);
}

export const fileSourceSpec = (file: string, taken: ReadonlySet<string>): SourceSpec => ({ name: sourceName(file, taken), title: sourceTitle(file), origin: { type: "file" } });

export interface DropPlan {
  /** Data files and where they go: an existing source, or a new one when `into` is null. */
  loads: { file: DroppedFile; into: string | null }[];
  /** Files left to the composer. */
  rest: DroppedFile[];
}

/** Where dropped files go: on the canvas, the first data file replaces the file source under the point; the others make new sources. */
export function routeDrop(files: DroppedFile[], onCanvas: boolean, fileSourceUnder: string | null): DropPlan {
  if (!onCanvas) return { loads: [], rest: files };
  const data = files.filter((f) => isDataFile(f.name));
  const rest = files.filter((f) => !isDataFile(f.name));
  return { loads: data.map((file, i) => ({ file, into: i === 0 ? fileSourceUnder : null })), rest };
}

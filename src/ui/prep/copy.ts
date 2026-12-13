import type { Check, ColumnType } from "../../board/prep";
import { num } from "../../board/kinds/format";


export const TYPE_LABEL: Record<ColumnType, string> = { text: "texto", number: "número", integer: "número", date: "fecha", datetime: "fecha y hora", boolean: "sí/no" };

const list = (cols: string[]) => (cols.length === 1 ? cols[0] : `${cols.slice(0, -1).join(", ")} y ${cols.at(-1)}`);

/** A check in words, with the columns it names. */
export function checkWords(c: Check): { text: string; columns: string[] } {
  if (c.type === "unique") return { text: c.columns.length === 1 ? `${c.columns[0]} no se repite` : `${list(c.columns)} no se repiten juntas`, columns: c.columns };
  if (c.type === "complete") return { text: `Toda fila tiene ${list(c.columns)}`, columns: c.columns };
  return { text: c.says, columns: [] };
}

/** "14 valores repetidos", "3 filas sin valor", "2 filas no la cumplen". */
export function failingText(c: Check, failing: number): string {
  const one = failing === 1;
  if (c.type === "unique") return `${num(failing)} ${one ? "valor repetido" : "valores repetidos"}`;
  if (c.type === "complete") return `${num(failing)} ${one ? "fila" : "filas"} sin valor`;
  return `${num(failing)} ${one ? "fila no la cumple" : "filas no la cumplen"}`;
}

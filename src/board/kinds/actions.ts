import { z } from "zod";
import { cellText, type Row } from "../../live/data";
import { rulesSchema } from "./color";
import { keyText } from "./rows";
import type { NodeAction } from "./types";

export const formatSchema = z.strictObject({
  column: z.string().min(1),
  rules: rulesSchema,
  display: z.enum(["text", "bar", "code"]).default("text"),
  tone: z.boolean().default(false),
});

const label = z.string().trim().min(1).max(40);
const template = z.string().trim().min(1).max(500);
export const actionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ label, kind: z.literal("open_url"), url: template.regex(/^https?:\/\/[^\s]/i, "url must start with http:// or https://") }),
  z.strictObject({ label, kind: z.literal("copy"), text: template }),
]);

export const formatsSchema = z.array(formatSchema).max(12).default([]);
export const actionsSchema = z.array(actionSchema).max(4).default([]);

export type ColumnFormat = z.output<typeof formatSchema>;
export type RowAction = z.output<typeof actionSchema>;
export type ActionItem = { label: string; action: NodeAction | null; hint?: string };

/** `tpl` with each `{column}` replaced by that cell; null when a column is not in the row. */
export function fillTemplate(tpl: string, row: Row, encode: boolean): string | null {
  let missing = false;
  const out = tpl.replace(/\{([^{}]+)\}/g, (_, name: string) => {
    if (!(name in row)) {
      missing = true;
      return "";
    }
    const text = cellText(row[name]);
    return encode ? encodeURIComponent(text) : text;
  });
  return missing ? null : out;
}

/** The URL an open_url action opens for `row`, or null when it is not an http(s) URL. */
export function actionUrl(tpl: string, row: Row): string | null {
  const filled = fillTemplate(tpl, row, true);
  if (!filled) return null;
  try {
    const url = new URL(filled);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function actionOf(a: RowAction, row: Row): NodeAction | null {
  if (a.kind === "open_url") {
    const url = actionUrl(a.url, row);
    return url ? { kind: "open_url", url } : null;
  }
  const text = fillTemplate(a.text, row, false);
  return text === null ? null : { kind: "copy", text };
}

/** The declared actions for `row`, then attaching it to the conversation while the board takes edits and a key column exists. */
export function actionItems(actions: readonly RowAction[], row: Row, keyColumn: string | null, edit: boolean | undefined, attachLabel: string): ActionItem[] {
  const out: ActionItem[] = actions.map((a) => {
    const action = actionOf(a, row);
    return { label: a.label, action, hint: action ? undefined : "Falta una columna o el enlace no es válido" };
  });
  if (edit && keyColumn) out.push({ label: attachLabel, action: { kind: "attach_row", column: keyColumn, key: keyText(row[keyColumn]) } });
  return out;
}

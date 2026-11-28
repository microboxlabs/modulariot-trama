import type { AppId } from "../ai/apps";

/** One conversation of a project, as Trama saw it through its hooks and its own composer. */
export interface SessionRecord {
  id: string;
  app: AppId;
  title: string;
  startedAt: number;
  lastAt: number;
}

export const MAX_RECORDS = 50;
const ID = /^[A-Za-z0-9-]{8,64}$/;

/** First line of what the person wrote, without Trama's board hint, at most 80 characters. */
export function titleFrom(prompt: string | null | undefined): string {
  const text = (prompt ?? "").replace(/\n*\(Trama: [\s\S]*\)\s*$/, "").trim();
  const line = text.split("\n").find((l) => l.trim())?.trim() ?? "";
  if (!line) return "Conversación sin título";
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

/** Adds or refreshes a session, newest first, keeping at most MAX_RECORDS. Ignores malformed ids. */
export function upsert(list: SessionRecord[], rec: { id: string; app: AppId; at: number; title?: string }): SessionRecord[] {
  if (!ID.test(rec.id)) return list;
  const found = list.find((r) => r.id === rec.id);
  const next: SessionRecord = found
    ? { ...found, lastAt: Math.max(found.lastAt, rec.at), title: found.title === "Conversación sin título" && rec.title ? rec.title : found.title }
    : { id: rec.id, app: rec.app, title: rec.title || "Conversación sin título", startedAt: rec.at, lastAt: rec.at };
  return [next, ...list.filter((r) => r.id !== rec.id)].sort((a, b) => b.lastAt - a.lastAt).slice(0, MAX_RECORDS);
}

export function parseIndex(text: string | null): SessionRecord[] {
  try {
    const v = JSON.parse(text ?? "[]");
    return Array.isArray(v)
      ? v.filter((r): r is SessionRecord => r && typeof r.id === "string" && ID.test(r.id) && typeof r.app === "string" && typeof r.title === "string")
      : [];
  } catch {
    return [];
  }
}

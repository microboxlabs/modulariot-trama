export interface ReleaseNote {
  version: string;
  /** Markdown without the title line. */
  body: string;
  date: string | null;
}

const files = import.meta.glob<string>("./v*.md", { query: "?raw", import: "default", eager: true });

export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

export function parseNote(version: string, text: string): ReleaseNote {
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  if (lines[0]?.startsWith("# ")) lines.shift();
  const date = lines.find((l) => l.startsWith("### Fecha:"))?.slice("### Fecha:".length).trim() ?? null;
  const body = lines.filter((l) => !l.startsWith("### Fecha:")).join("\n").trim();
  return { version, body, date };
}

/** Notes bundled with the app, newest first. */
export function bundledNotes(source: Record<string, string> = files): ReleaseNote[] {
  return Object.entries(source)
    .map(([path, text]) => [/v(\d+\.\d+\.\d+)\.md$/.exec(path)?.[1], text] as const)
    .filter((entry): entry is readonly [string, string] => !!entry[0])
    .map(([version, text]) => parseNote(version, text))
    .sort((a, b) => compareVersions(b.version, a.version));
}

/** Notes up to the installed version; later files belong to a release not yet built. */
export function notesUpTo(installed: string, notes = bundledNotes()): ReleaseNote[] {
  return notes.filter((n) => compareVersions(n.version, installed) <= 0);
}

export const SEEN_VERSION = "trama:notes-seen";

/** Whether to open the notes now: once after the version changes, never on a first install. */
export function shouldShowAfterUpdate(installed: string, seen: string | null): boolean {
  return seen !== null && compareVersions(installed, seen) > 0;
}

export type Measure = (s: string) => number;

const ELLIPSIS = "…";

function breakWord(word: string, maxWidth: number, measure: Measure): string[] {
  const parts: string[] = [];
  let cur = "";
  for (const ch of word) {
    if (cur && measure(cur + ch) > maxWidth) {
      parts.push(cur);
      cur = ch;
    } else cur += ch;
  }
  if (cur) parts.push(cur);
  return parts;
}

export const isSpace = (s: string) => /^(?:(?![\u00a0\u202f])\s)+$/.test(s);

/** Words and the runs of space between them where a line may break; a no-break space and the space before "%" do not break. */
export function breakParts(text: string): string[] {
  const out: string[] = [];
  for (const part of text.split(/((?:(?![\u00a0\u202f])\s)+)/)) {
    if (!part) continue;
    const n = out.length;
    if (part.startsWith("%") && n >= 2 && isSpace(out[n - 1])) out.splice(n - 2, 2, `${out[n - 2]} ${part}`);
    else out.push(part);
  }
  return out;
}

/** Word wrap with explicit newlines kept and over-long words split, like `white-space: pre-wrap; overflow-wrap: anywhere`. */
export function wrapText(text: string, maxWidth: number, measure: Measure): string[] {
  const lines: string[] = [];
  for (const para of text.split("\n")) {
    const words = breakParts(para);
    let line = "";
    for (const w of words) {
      const candidate = line + w;
      if (measure(candidate) <= maxWidth) {
        line = candidate;
        continue;
      }
      if (isSpace(w)) {
        lines.push(line);
        line = "";
        continue;
      }
      if (line.trim()) lines.push(line.trimEnd());
      line = "";
      if (measure(w) > maxWidth) {
        const pieces = breakWord(w, maxWidth, measure);
        lines.push(...pieces.slice(0, -1));
        line = pieces[pieces.length - 1] ?? "";
      } else line = w;
    }
    lines.push(line.trimEnd());
  }
  return lines;
}

/** Keeps the lines that fit in `maxLines`; when some are cut, the last kept line ends with an ellipsis. */
export function clampLines(lines: string[], maxLines: number, maxWidth: number, measure: Measure): string[] {
  if (maxLines <= 0) return [];
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  let last = kept[maxLines - 1].trimEnd();
  while (last && measure(last + ELLIPSIS) > maxWidth) last = last.slice(0, -1);
  kept[maxLines - 1] = last.trimEnd() + ELLIPSIS;
  return kept;
}

import { isColor, type Color } from "./style";

/** Inline colour as a Pandoc bracketed span: `[text]{.red}`, `[text]{.bg-yellow}`, `[text]{.red .bg-yellow}`. */
export interface Span {
  inner: string;
  color?: Color;
  bg?: Color;
  length: number;
}

const ATTRS = /^\{\s*((?:\.[a-z-]+\s*)+)\}/;

function classes(list: string): Pick<Span, "color" | "bg"> | null {
  const out: Pick<Span, "color" | "bg"> = {};
  for (const c of list.trim().split(/\s+/)) {
    const name = c.slice(1);
    if (name.startsWith("bg-") && isColor(name.slice(3))) out.bg = name.slice(3) as Color;
    else if (isColor(name)) out.color = name;
    else return null;
  }
  return out;
}

/** The span that starts at the beginning of `src`, or null. Brackets nest; `\]` is escaped. */
export function spanAt(src: string): Span | null {
  if (!src.startsWith("[")) return null;
  let depth = 0;
  let i = 0;
  for (; i < src.length; i++) {
    const ch = src[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "\n" && src[i + 1] === "\n") return null;
    if (ch === "[") depth++;
    else if (ch === "]" && --depth === 0) break;
  }
  if (depth !== 0) return null;
  const m = ATTRS.exec(src.slice(i + 1));
  if (!m) return null;
  const c = classes(m[1]);
  if (!c) return null;
  return { inner: src.slice(1, i), ...c, length: i + 1 + m[0].length };
}

export function spanAttrs(color?: Color | null, bg?: Color | null): string {
  const parts = [color ? `.${color}` : "", bg ? `.bg-${bg}` : ""].filter(Boolean);
  return parts.length ? `{${parts.join(" ")}}` : "";
}

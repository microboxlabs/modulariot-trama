import MarkdownIt from "markdown-it";
import { spanAt } from "./span";
import type { Color } from "./style";

export const ASSET_SCHEME = "asset:";

export interface TextRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  code?: boolean;
  href?: string;
  color?: Color;
  bg?: Color;
}

export type Inline = TextRun | { br: true } | { image: { src: string; alt: string } };

export type Block =
  | { t: "p"; runs: Inline[]; quote: number }
  | { t: "h"; level: 1 | 2 | 3; runs: Inline[]; quote: number }
  | { t: "li"; runs: Inline[]; quote: number; depth: number; marker: string; check?: { done: boolean; line: number } }
  | { t: "code"; text: string; quote: number }
  | { t: "hr"; quote: number }
  | { t: "table"; head: Inline[][]; rows: Inline[][][]; align: ("left" | "center" | "right")[]; quote: number }
  | { t: "img"; src: string; alt: string; quote: number };

const md = new MarkdownIt({ html: false, linkify: true, breaks: true });
type Token = ReturnType<typeof md.parse>[number];
md.validateLink = (url: string) => /^(https?:|mailto:|asset:)/i.test(url.trim());
md.inline.ruler.before("link", "note_span", (state, silent) => {
  if (state.src.charCodeAt(state.pos) !== 0x5b) return false;
  const span = spanAt(state.src.slice(state.pos, state.posMax));
  if (!span) return false;
  const start = state.pos;
  if (!silent) {
    const open = state.push("note_span_open", "span", 1);
    open.meta = { color: span.color, bg: span.bg };
    const max = state.posMax;
    state.pos = start + 1;
    state.posMax = start + 1 + span.inner.length;
    state.md.inline.tokenize(state);
    state.posMax = max;
    state.push("note_span_close", "span", -1);
  }
  state.pos = start + span.length;
  return true;
});

export const isAssetUrl = (src: string) => src.startsWith(ASSET_SCHEME);
export const assetName = (src: string) => (isAssetUrl(src) ? src.slice(ASSET_SCHEME.length) : null);
const isWebUrl = (href: string) => /^(https?:|mailto:)/i.test(href);

interface Marks {
  bold: number;
  italic: number;
  strike: number;
  href: string[];
  color: (Color | undefined)[];
  bg: (Color | undefined)[];
}

function inlineRuns(tokens: Token[] = []): Inline[] {
  const out: Inline[] = [];
  const m: Marks = { bold: 0, italic: 0, strike: 0, href: [], color: [], bg: [] };
  const run = (text: string, code = false): TextRun => {
    const r: TextRun = { text };
    if (m.bold) r.bold = true;
    if (m.italic) r.italic = true;
    if (m.strike) r.strike = true;
    if (code) r.code = true;
    const href = m.href.at(-1);
    if (href) r.href = href;
    const color = m.color.findLast(Boolean);
    const bg = m.bg.findLast(Boolean);
    if (color) r.color = color;
    if (bg) r.bg = bg;
    return r;
  };
  for (const t of tokens) {
    switch (t.type) {
      case "text":
        if (t.content) out.push(run(t.content));
        break;
      case "code_inline":
        out.push(run(t.content, true));
        break;
      case "softbreak":
      case "hardbreak":
        out.push({ br: true });
        break;
      case "strong_open": m.bold++; break;
      case "strong_close": m.bold--; break;
      case "em_open": m.italic++; break;
      case "em_close": m.italic--; break;
      case "s_open": m.strike++; break;
      case "s_close": m.strike--; break;
      case "link_open": {
        const href = String(t.attrGet("href") ?? "");
        m.href.push(isWebUrl(href) ? href : "");
        break;
      }
      case "link_close": m.href.pop(); break;
      case "note_span_open":
        m.color.push((t.meta as { color?: Color } | null)?.color);
        m.bg.push((t.meta as { bg?: Color } | null)?.bg);
        break;
      case "note_span_close":
        m.color.pop();
        m.bg.pop();
        break;
      case "image":
        out.push({ image: { src: String(t.attrGet("src") ?? ""), alt: t.content || (t.children ?? []).map((c) => c.content).join("") } });
        break;
    }
  }
  return out;
}

const TASK = /^\[([ xX])\]\s/;

/** Splits runs at images so each image is its own block; `make` gets the index of the piece. */
function pushRuns(out: Block[], make: (runs: Inline[], index: number) => Block, runs: Inline[], quote: number, keepEmpty = false) {
  let cur: Inline[] = [];
  let made = 0;
  const flush = () => {
    while (cur.length && "br" in cur[0]) cur.shift();
    while (cur.length && "br" in cur[cur.length - 1]) cur.pop();
    if (cur.length) out.push(make(cur, made++));
    cur = [];
  };
  for (const r of runs) {
    if ("image" in r) {
      flush();
      out.push({ t: "img", src: r.image.src, alt: r.image.alt, quote });
      made++;
    } else cur.push(r);
  }
  flush();
  if (!made && keepEmpty) out.push(make([], 0));
}

/** The blocks of a note's Markdown, for drawing it on the board. */
export function parseNote(text: string): Block[] {
  const tokens = md.parse(text, {});
  const out: Block[] = [];
  let quote = 0;
  const lists: { ordered: boolean; n: number }[] = [];
  const items: { first: boolean; marker: string; line: number }[] = [];
  let heading: 1 | 2 | 3 | null = null;
  let table: { head: Inline[][]; rows: Inline[][][]; align: ("left" | "center" | "right")[]; inHead: boolean; row: Inline[][] } | null = null;

  for (const t of tokens) {
    switch (t.type) {
      case "blockquote_open": quote++; break;
      case "blockquote_close": quote--; break;
      case "bullet_list_open": lists.push({ ordered: false, n: 0 }); break;
      case "ordered_list_open": lists.push({ ordered: true, n: Number(t.attrGet("start") ?? 1) - 1 }); break;
      case "bullet_list_close":
      case "ordered_list_close":
        lists.pop();
        break;
      case "list_item_open": {
        const l = lists.at(-1)!;
        l.n++;
        items.push({ first: true, marker: l.ordered ? `${l.n}.` : lists.length % 2 ? "•" : "◦", line: t.map?.[0] ?? -1 });
        break;
      }
      case "list_item_close": items.pop(); break;
      case "heading_open": heading = Math.min(3, Number(t.tag.slice(1))) as 1 | 2 | 3; break;
      case "heading_close": heading = null; break;
      case "hr": out.push({ t: "hr", quote }); break;
      case "code_block":
      case "fence":
        out.push({ t: "code", text: t.content.replace(/\n$/, ""), quote });
        break;
      case "table_open": table = { head: [], rows: [], align: [], inHead: false, row: [] }; break;
      case "thead_open": if (table) table.inHead = true; break;
      case "thead_close": if (table) table.inHead = false; break;
      case "tr_open": if (table) table.row = []; break;
      case "tr_close":
        if (table) {
          if (table.inHead) table.head = table.row;
          else table.rows.push(table.row);
        }
        break;
      case "th_open":
      case "td_open":
        if (table && table.inHead) {
          const s = String(t.attrGet("style") ?? "");
          table.align.push(s.includes("center") ? "center" : s.includes("right") ? "right" : "left");
        }
        break;
      case "table_close":
        if (table) out.push({ t: "table", head: table.head, rows: table.rows, align: table.align, quote });
        table = null;
        break;
      case "inline": {
        const runs = inlineRuns(t.children ?? []);
        if (table) {
          table.row.push(runs);
          break;
        }
        if (heading) {
          const level = heading;
          pushRuns(out, (r) => ({ t: "h", level, runs: r, quote }), runs, quote);
          break;
        }
        const item = items.at(-1);
        if (item) {
          const depth = items.length - 1;
          let check: { done: boolean; line: number } | undefined;
          if (item.first) {
            const head = runs[0];
            const m = head && "text" in head ? TASK.exec(head.text) : null;
            if (m && "text" in head) {
              check = { done: m[1] !== " ", line: item.line };
              head.text = head.text.slice(m[0].length);
              if (!head.text) runs.shift();
            }
          }
          const first = item.first;
          item.first = false;
          pushRuns(out, (r, i) => {
            const lead = first && i === 0;
            return { t: "li", runs: r, quote, depth, marker: lead ? item.marker : "", ...(lead && check ? { check } : {}) };
          }, runs, quote, first);
          break;
        }
        pushRuns(out, (r) => ({ t: "p", runs: r, quote }), runs, quote);
        break;
      }
    }
  }
  return out;
}

/** The note's Markdown with the task on source line `line` checked or unchecked. */
export function toggleTask(text: string, line: number): string {
  const lines = text.split("\n");
  const l = lines[line];
  if (l === undefined) return text;
  const next = l.replace(/^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+)\[([ xX])\]/, (_, pre: string, mark: string) => `${pre}[${mark === " " ? "x" : " "}]`);
  if (next === l) return text;
  lines[line] = next;
  return lines.join("\n");
}

/** Plain text of a note for titles and lists: Markdown markers and colour spans removed. */
export function plainText(text: string): string {
  const lines: string[] = [];
  for (const b of parseNote(text)) {
    if (b.t === "code") lines.push(b.text);
    else if (b.t === "img") lines.push(b.alt || "Imagen");
    else if (b.t === "table") lines.push([b.head, ...b.rows].map((r) => r.map(runsText).join(" · ")).join("\n"));
    else if (b.t !== "hr") lines.push(runsText(b.runs));
  }
  return lines.join("\n");
}

const runsText = (runs: Inline[]) => runs.map((r) => ("text" in r ? r.text : "br" in r ? "\n" : r.image.alt)).join("");

/** The asset names a note's Markdown points at. */
export function noteAssets(text: string): string[] {
  const out = new Set<string>();
  const visit = (runs: Inline[]) => runs.forEach((r) => "image" in r && assetName(r.image.src) && out.add(assetName(r.image.src)!));
  for (const b of parseNote(text)) {
    if (b.t === "img") {
      const n = assetName(b.src);
      if (n) out.add(n);
    } else if (b.t === "table") [b.head, ...b.rows].forEach((r) => r.forEach(visit));
    else if ("runs" in b) visit(b.runs);
  }
  return [...out];
}

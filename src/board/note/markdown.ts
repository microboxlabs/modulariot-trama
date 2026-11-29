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
  if (state.src.codePointAt(state.pos) !== 0x5b) return false;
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

const isBreak = (r: Inline | undefined) => !!r && "br" in r;

/** Splits runs at images so each image is its own block; `make` gets the index of the piece. */
function pushRuns(out: Block[], make: (runs: Inline[], index: number) => Block, runs: Inline[], quote: number, keepEmpty = false) {
  let cur: Inline[] = [];
  let made = 0;
  const flush = () => {
    while (isBreak(cur[0])) cur.shift();
    while (isBreak(cur.at(-1))) cur.pop();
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

type Align = "left" | "center" | "right";
type ListState = { ordered: boolean; n: number };
type ItemState = { first: boolean; marker: string; line: number };
type TableState = { head: Inline[][]; rows: Inline[][][]; align: Align[]; inHead: boolean; row: Inline[][] };

function listMarker(l: ListState, depth: number): string {
  if (l.ordered) return `${l.n}.`;
  return depth % 2 ? "•" : "◦";
}

function alignOf(style: string): Align {
  if (style.includes("center")) return "center";
  if (style.includes("right")) return "right";
  return "left";
}

/** Removes a leading `[ ]` or `[x]` from the runs and returns the task it marks. */
function takeTask(runs: Inline[], line: number): { done: boolean; line: number } | undefined {
  const head = runs[0];
  if (!head || !("text" in head)) return undefined;
  const m = TASK.exec(head.text);
  if (!m) return undefined;
  head.text = head.text.slice(m[0].length);
  if (!head.text) runs.shift();
  return { done: m[1] !== " ", line };
}

class NoteParser {
  readonly out: Block[] = [];
  private quote = 0;
  private readonly lists: ListState[] = [];
  private readonly items: ItemState[] = [];
  private heading: 1 | 2 | 3 | null = null;
  private table: TableState | null = null;

  token(t: Token) {
    switch (t.type) {
      case "blockquote_open": this.quote++; break;
      case "blockquote_close": this.quote--; break;
      case "bullet_list_open": this.lists.push({ ordered: false, n: 0 }); break;
      case "ordered_list_open": this.lists.push({ ordered: true, n: Number(t.attrGet("start") ?? 1) - 1 }); break;
      case "bullet_list_close":
      case "ordered_list_close":
        this.lists.pop();
        break;
      case "list_item_open": this.openItem(t); break;
      case "list_item_close": this.items.pop(); break;
      case "heading_open": this.heading = Math.min(3, Number(t.tag.slice(1))) as 1 | 2 | 3; break;
      case "heading_close": this.heading = null; break;
      case "hr": this.out.push({ t: "hr", quote: this.quote }); break;
      case "code_block":
      case "fence":
        this.out.push({ t: "code", text: t.content.replace(/\n$/, ""), quote: this.quote });
        break;
      case "table_open": this.table = { head: [], rows: [], align: [], inHead: false, row: [] }; break;
      case "thead_open": this.setHead(true); break;
      case "thead_close": this.setHead(false); break;
      case "tr_open": this.openRow(); break;
      case "tr_close": this.closeRow(); break;
      case "th_open":
      case "td_open":
        this.openCell(t);
        break;
      case "table_close": this.closeTable(); break;
      case "inline": this.inline(t); break;
    }
  }

  private openItem(t: Token) {
    const l = this.lists.at(-1)!;
    l.n++;
    this.items.push({ first: true, marker: listMarker(l, this.lists.length), line: t.map?.[0] ?? -1 });
  }

  private setHead(on: boolean) {
    if (this.table) this.table.inHead = on;
  }

  private openRow() {
    if (this.table) this.table.row = [];
  }

  private closeRow() {
    const table = this.table;
    if (!table) return;
    if (table.inHead) table.head = table.row;
    else table.rows.push(table.row);
  }

  private openCell(t: Token) {
    if (this.table?.inHead) this.table.align.push(alignOf(String(t.attrGet("style") ?? "")));
  }

  private closeTable() {
    const table = this.table;
    if (table) this.out.push({ t: "table", head: table.head, rows: table.rows, align: table.align, quote: this.quote });
    this.table = null;
  }

  private inline(t: Token) {
    const runs = inlineRuns(t.children ?? []);
    const quote = this.quote;
    if (this.table) {
      this.table.row.push(runs);
      return;
    }
    if (this.heading) {
      const level = this.heading;
      pushRuns(this.out, (r) => ({ t: "h", level, runs: r, quote }), runs, quote);
      return;
    }
    const item = this.items.at(-1);
    if (item) {
      this.listInline(item, runs);
      return;
    }
    pushRuns(this.out, (r) => ({ t: "p", runs: r, quote }), runs, quote);
  }

  private listInline(item: ItemState, runs: Inline[]) {
    const quote = this.quote;
    const depth = this.items.length - 1;
    const first = item.first;
    const check = first ? takeTask(runs, item.line) : undefined;
    item.first = false;
    pushRuns(
      this.out,
      (r, i) => {
        const lead = first && i === 0;
        return { t: "li", runs: r, quote, depth, marker: lead ? item.marker : "", ...(lead && check ? { check } : {}) };
      },
      runs,
      quote,
      first,
    );
  }
}

/** The blocks of a note's Markdown, for drawing it on the board. */
export function parseNote(text: string): Block[] {
  const parser = new NoteParser();
  for (const t of md.parse(text, {})) parser.token(t);
  return parser.out;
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

function inlineText(r: Inline): string {
  if ("text" in r) return r.text;
  if ("br" in r) return "\n";
  return r.image.alt;
}

const runsText = (runs: Inline[]) => runs.map(inlineText).join("");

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

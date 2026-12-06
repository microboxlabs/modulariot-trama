// Note Markdown as HTML for story documents, through the parser the board draws notes with.
import { parseNote, type Block, type Inline } from "../board/note/markdown";

export const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export function inlineHtml(runs: Inline[]): string {
  return runs
    .map((r) => {
      if ("br" in r) return "<br>";
      if ("image" in r) return "";
      let h = esc(r.text);
      if (r.code) h = `<code>${h}</code>`;
      if (r.bold) h = `<strong>${h}</strong>`;
      if (r.italic) h = `<em>${h}</em>`;
      if (r.strike) h = `<s>${h}</s>`;
      if (r.color || r.bg) h = `<span class="tag tone-${r.bg ?? r.color}">${h}</span>`;
      if (r.href) h = `<a href="${esc(r.href)}">${h}</a>`;
      return h;
    })
    .join("");
}

function runText(r: Inline): string {
  if ("text" in r) return r.text;
  return "br" in r ? " " : "";
}

export const inlineText = (runs: Inline[]) => runs.map(runText).join("");

type Li = Extract<Block, { t: "li" }>;
type OpenList = { tag: string; depth: number }[];

/** Closes the open lists deeper than `depth`. */
function closeLists(open: OpenList, depth: number): string {
  let out = "";
  while (open.length && open.at(-1)!.depth > depth) out += `</li></${open.pop()!.tag}>`;
  return out;
}

const listTag = (b: Li) => (/\d/.test(b.marker) ? "ol" : "ul");

function openList(open: OpenList, b: Li): string {
  const tag = listTag(b);
  open.push({ tag, depth: b.depth });
  const first = Number.parseInt(b.marker, 10);
  const start = tag === "ol" && first !== 1 && Number.isFinite(first) ? ` start="${first}"` : "";
  return `<${tag}${start}${b.check ? ' class="tasks"' : ""}>`;
}

function itemStart(b: Li): string {
  if (!b.check) return "<li>";
  const done = b.check.done ? " done" : "";
  return `<li class="task${done}"><span class="box${done}" aria-label="${b.check.done ? "hecho" : "pendiente"}"></span>`;
}

function listHtml(items: Li[]): string {
  let out = "";
  const open: OpenList = [];
  let itemOpen = false;
  for (const b of items) {
    if (!b.marker && itemOpen) {
      out += `<br>${inlineHtml(b.runs)}`;
      continue;
    }
    out += closeLists(open, b.depth);
    const top = open.at(-1);
    if (top?.depth === b.depth && top.tag !== listTag(b)) out += closeLists(open, b.depth - 1);
    if (!open.length || open.at(-1)!.depth < b.depth) out += openList(open, b);
    else if (itemOpen) out += "</li>";
    out += itemStart(b) + inlineHtml(b.runs);
    itemOpen = true;
  }
  return out + closeLists(open, -Infinity);
}

function tableHtml(b: Extract<Block, { t: "table" }>): string {
  const cell = (tag: string, runs: Inline[], i: number) => {
    const align = b.align[i];
    const style = align && align !== "left" ? ` style="text-align:${align}"` : "";
    return `<${tag}${style}>${inlineHtml(runs)}</${tag}>`;
  };
  const head = b.head.length ? `<thead><tr>${b.head.map((c, i) => cell("th", c, i)).join("")}</tr></thead>` : "";
  const rows = b.rows.map((r) => `<tr>${r.map((c, i) => cell("td", c, i)).join("")}</tr>`).join("");
  return `<div class="table"><table>${head}<tbody>${rows}</tbody></table></div>`;
}

function blockHtml(b: Exclude<Block, Li>, shift: number): string {
  switch (b.t) {
    case "p":
      return b.quote ? `<blockquote><p>${inlineHtml(b.runs)}</p></blockquote>` : `<p>${inlineHtml(b.runs)}</p>`;
    case "h": {
      const level = Math.min(6, b.level + shift);
      return `<h${level}>${inlineHtml(b.runs)}</h${level}>`;
    }
    case "code":
      return `<pre><code>${esc(b.text)}</code></pre>`;
    case "hr":
      return "<hr>";
    case "table":
      return tableHtml(b);
    case "img":
      return "";
  }
}

/** `blocks` as HTML; headings move down `shift` levels so a note's `#` sits under the section's own heading. */
export function blocksHtml(blocks: Block[], shift = 2): string {
  let out = "";
  for (let i = 0; i < blocks.length; ) {
    const b = blocks[i];
    if (b.t === "li") {
      const run: Li[] = [];
      while (i < blocks.length && blocks[i].t === "li") run.push(blocks[i++] as Li);
      out += listHtml(run);
      continue;
    }
    out += blockHtml(b, shift);
    i++;
  }
  return out;
}

export const markdownHtml = (text: string | undefined, shift = 2) => (text?.trim() ? blocksHtml(parseNote(text), shift) : "");

/** Inline Markdown of one line, for headings and captions. */
export function lineHtml(text: string): string {
  const b = parseNote(text)[0];
  return b && "runs" in b ? inlineHtml(b.runs) : esc(text);
}

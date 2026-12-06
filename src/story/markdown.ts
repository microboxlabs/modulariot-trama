// Note Markdown as HTML for story documents, through the parser the board draws notes with.
import { parseNote, type Block, type Inline } from "../board/note/markdown";

export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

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

export const inlineText = (runs: Inline[]) => runs.map((r) => ("text" in r ? r.text : "br" in r ? " " : "")).join("");

type Li = Extract<Block, { t: "li" }>;

function listHtml(items: Li[]): string {
  let out = "";
  const open: { tag: string; depth: number }[] = [];
  let itemOpen = false;
  for (const b of items) {
    if (!b.marker && itemOpen) {
      out += `<br>${inlineHtml(b.runs)}`;
      continue;
    }
    while (open.length && open.at(-1)!.depth > b.depth) {
      out += `</li></${open.pop()!.tag}>`;
    }
    if (!open.length || open.at(-1)!.depth < b.depth) {
      const tag = /\d/.test(b.marker) ? "ol" : "ul";
      out += `<${tag}${b.check ? ' class="tasks"' : ""}>`;
      open.push({ tag, depth: b.depth });
    } else if (itemOpen) out += "</li>";
    const check = b.check ? `<span class="box${b.check.done ? " done" : ""}" aria-label="${b.check.done ? "hecho" : "pendiente"}"></span>` : "";
    out += `<li${b.check ? ` class="task${b.check.done ? " done" : ""}"` : ""}>${check}${inlineHtml(b.runs)}`;
    itemOpen = true;
  }
  while (open.length) out += `</li></${open.pop()!.tag}>`;
  return out;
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
    case "table": {
      const cell = (tag: string, runs: Inline[], i: number) => `<${tag}${b.align[i] && b.align[i] !== "left" ? ` style="text-align:${b.align[i]}"` : ""}>${inlineHtml(runs)}</${tag}>`;
      const head = b.head.length ? `<thead><tr>${b.head.map((c, i) => cell("th", c, i)).join("")}</tr></thead>` : "";
      return `<div class="table"><table>${head}<tbody>${b.rows.map((r) => `<tr>${r.map((c, i) => cell("td", c, i)).join("")}</tr>`).join("")}</tbody></table></div>`;
    }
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

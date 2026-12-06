// The default story of a board, without an agent: its notes become text, its views figures, the plan board's notes the frame.
import { isActiveBoard, isLive, type BoardDoc, type BoardNode, type BoardSummary, type Rect } from "../board/document";
import { presented } from "../board/presentation";
import { nodeLabel } from "../export/exporter";
import type { Figure, Section, Story } from "./story";

type Role = "question" | "findings" | "decisions" | "ops" | "limits" | "next" | "step" | "text";

const fold = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

const ROLE_HEADINGS: [Role, RegExp][] = [
  ["findings", /^(hallazgos|findings|resultados)$/],
  ["decisions", /^(decisiones|decisions|definiciones)$/],
  ["ops", /^(preguntas para la operacion|questions for the operation|preguntas abiertas|open questions)$/],
  ["limits", /^(limites|limitaciones|limits|limitations|supuestos|assumptions|alcance)$/],
  ["next", /^(proximos pasos|siguientes pasos|next steps|que sigue)$/],
];

interface Part {
  heading: string | null;
  level: number;
  lines: string[];
}

/** The note's Markdown cut at its headings. */
function partsOf(text: string): Part[] {
  const parts: Part[] = [{ heading: null, level: 0, lines: [] }];
  for (const line of text.split("\n")) {
    const m = /^(#{1,6})\s(.*)$/.exec(line);
    if (m) parts.push({ heading: m[2].trim(), level: m[1].length, lines: [] });
    else parts.at(-1)!.lines.push(line);
  }
  return parts.filter((p) => p.heading !== null || p.lines.some((l) => l.trim()));
}

const noteText = (n: BoardNode) => (typeof n.spec.text === "string" ? n.spec.text : "");
const bodyOf = (lines: string[]) => lines.join("\n").trim();
const stripMd = (s: string) => s.replace(/[*_`~]/g, "").replace(/\[([^[\]]*)\]\{[^}]*\}/g, "$1").trim();

function roleOf(n: BoardNode): Role {
  const parts = partsOf(noteText(n));
  const first = parts.find((p) => p.heading !== null);
  const heading = first ? fold(stripMd(first.heading!)).replace(/[:.]$/, "") : "";
  for (const [role, re] of ROLE_HEADINGS) if (re.test(heading)) return role;
  if (first?.level === 3 && /^\d+\.\s/.test(first.heading!) && /\*\*(pizarra|board|estado|status):\*\*/i.test(noteText(n))) return "step";
  if (first?.level === 1 && parts[0] === first && /\?\s*$/.test(stripMd(first.heading!))) return "question";
  return "text";
}

const ITEM = /^([-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/;

/** Top-level list items of `lines`, each with its indented lines; loose paragraphs count as items. */
function itemsOf(lines: string[]): { head: string; rest: string[]; done: boolean }[] {
  const out: { head: string; rest: string[]; done: boolean }[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const m = ITEM.exec(line);
    if (m) out.push({ head: line.slice(m[0].length).trim(), rest: [], done: /\[[xX]\]/.test(m[0]) });
    else if (/^\s/.test(line) && out.length) out.at(-1)!.rest.push(line.replace(/^\s+(?:[-*+]\s+)?/, ""));
    else out.push({ head: line.trim(), rest: [], done: false });
  }
  return out;
}

const MARK = String.raw`(?:\*\*|__)?`;
const LABEL_NAME = String.raw`(evidencia|evidence|pizarra|board|l[ií]mites?|limits?|limitaci[oó]n(?:es)?)`;
const LABEL = new RegExp(String.raw`${MARK}\b${LABEL_NAME}\b${MARK}\s*:\s*${MARK}`, "gi");
const DATE = /(?<!\s)\s*\(?\b(\d{4}-\d{2}-\d{2})\b\)?/g;
const trimSep = (s: string) => s.replace(/^[\s·;,—–-]+|(?<![\s·;,—–-])[\s·;,—–-]+$/g, "").trim();

interface Finding {
  statement: string;
  body: string;
  evidence: string;
  limits: string;
}

const joined = (a: string, b: string) => (a ? `${a} ${b}` : b);

/** Adds the labelled parts of `text` to `f`; returns the text before the first label. */
function takeLabels(f: Finding, text: string): string {
  const pieces = text.replace(DATE, "").split(LABEL);
  for (let i = 1; i < pieces.length; i += 2) {
    const value = trimSep(pieces[i + 1] ?? "");
    if (!value) continue;
    if (fold(pieces[i]).startsWith("lim")) f.limits = joined(f.limits, value);
    else f.evidence = joined(f.evidence, value);
  }
  return trimSep(pieces[0]);
}

/** One finding item: the statement, then `Evidencia:` and `Límite:` parts wherever they are. */
function findingOf(item: { head: string; rest: string[] }): Finding {
  const f: Finding = { statement: "", body: "", evidence: "", limits: "" };
  f.statement = takeLabels(f, item.head);
  const body = item.rest.map((r) => takeLabels(f, r)).filter(Boolean);
  const cut = f.statement.length > 170 ? /^(.{40,170}?[.;:])\s+(\S.*)$/s.exec(f.statement) : null;
  if (cut) {
    f.statement = cut[1];
    body.unshift(cut[2]);
  }
  f.body = body.join("\n\n");
  return f;
}

const STOP = new Set(["para", "como", "entre", "sobre", "desde", "hasta", "cada", "todos", "todas", "esta", "este", "estos", "estas", "with", "from", "that", "this", "what", "which", "where", "when", "segun", "porque", "tiene", "tienen", "total"]);
const words = (s: string) => new Set(fold(stripMd(s)).split(/[^a-z0-9ñ]+/).filter((w) => w.length >= 4 && !STOP.has(w)));

/** How much of a view's title the text names: the share of the title's words found. */
function overlap(text: string, title: string): number {
  const t = words(title);
  if (!t.size) return 0;
  const w = words(text);
  let hit = 0;
  for (const x of t) if (w.has(x)) hit++;
  return hit / t.size;
}

const center = (r: Rect) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });
const inside = (r: Rect, f: Rect) => {
  const c = center(r);
  return c.x >= f.x && c.x <= f.x + f.w && c.y >= f.y && c.y <= f.y + f.h;
};

/** Rows top to bottom, left to right within a row: an item starts a row unless its top is above the row's first centre. */
function byRows<T extends Rect>(items: T[]): T[] {
  const sorted = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
  const out: T[] = [];
  let row: T[] = [];
  let line = -Infinity;
  for (const it of sorted) {
    if (row.length && it.y >= line) {
      out.push(...row.toSorted((a, b) => a.x - b.x));
      row = [];
    }
    if (!row.length) line = center(it).y;
    row.push(it);
  }
  out.push(...row.toSorted((a, b) => a.x - b.x));
  return out;
}

/** Nodes by position: frames as blocks, rows within each. */
function placeOrder(doc: Pick<BoardDoc, "frames">, nodes: BoardNode[]): BoardNode[] {
  const frames = Object.values(doc.frames ?? {}).sort((a, b) => a.w * a.h - b.w * b.h);
  const groups = new Map<string, BoardNode[]>();
  const loose: (Rect & { node?: BoardNode; frame?: string })[] = [];
  for (const n of nodes) {
    const f = frames.find((fr) => inside(n, fr));
    if (f) {
      if (!groups.has(f.id)) groups.set(f.id, []);
      groups.get(f.id)!.push(n);
    } else loose.push({ x: n.x, y: n.y, w: n.w, h: n.h, node: n });
  }
  for (const f of frames) if (groups.has(f.id)) loose.push({ x: f.x, y: f.y, w: f.w, h: f.h, frame: f.id });
  return byRows(loose).flatMap((it) => (it.node ? [it.node] : byRows(groups.get(it.frame!)!)));
}

/** Nodes in reading order: frames as blocks, rows within each, then edges move a node after the nodes that point to it. */
export function readingOrder(doc: Pick<BoardDoc, "edges" | "frames">, nodes: BoardNode[]): BoardNode[] {
  const base = placeOrder(doc, nodes);
  const index = new Map(base.map((n, i) => [n.id, i]));
  const incoming = new Map(base.map((n) => [n.id, 0]));
  const next = new Map<string, string[]>();
  for (const e of Object.values(doc.edges)) {
    if (!index.has(e.from) || !index.has(e.to) || e.from === e.to) continue;
    incoming.set(e.to, incoming.get(e.to)! + 1);
    next.set(e.from, [...(next.get(e.from) ?? []), e.to]);
  }
  const out: BoardNode[] = [];
  const left = new Set(base.map((n) => n.id));
  while (left.size) {
    const pick = base.find((n) => left.has(n.id) && incoming.get(n.id) === 0) ?? base.find((n) => left.has(n.id))!;
    left.delete(pick.id);
    out.push(pick);
    for (const to of next.get(pick.id) ?? []) incoming.set(to, incoming.get(to)! - 1);
  }
  return out;
}

interface Notes {
  question?: BoardNode;
  findings: BoardNode[];
  decisions: BoardNode[];
  ops: BoardNode[];
  limits: BoardNode[];
  next: BoardNode[];
  steps: BoardNode[];
  text: BoardNode[];
}

function classify(ordered: BoardNode[]): Notes {
  const notes: Notes = { findings: [], decisions: [], ops: [], limits: [], next: [], steps: [], text: [] };
  for (const n of ordered) {
    if (n.kind !== "note") continue;
    const role = roleOf(n);
    if (role === "question") {
      if (notes.question) notes.text.push(n);
      else notes.question = n;
    } else if (role === "step") notes.steps.push(n);
    else notes[role].push(n);
  }
  return notes;
}

/** Everything below a note's first heading. */
const afterHeading = (n: BoardNode) => {
  const parts = partsOf(noteText(n));
  const i = parts.findIndex((p) => p.heading !== null);
  return parts.slice(Math.max(0, i));
};

function questionOf(n: BoardNode): { question: string; context: string; hypotheses: string } {
  const [head, ...rest] = afterHeading(n);
  const hyp = rest.find((p) => /^(hip[oó]tesis|hypotheses)$/i.test(stripMd(p.heading ?? "")));
  const others = rest.filter((p) => p !== hyp).map((p) => (p.heading ? `### ${p.heading}\n${bodyOf(p.lines)}` : bodyOf(p.lines)));
  const hypotheses = hyp ? itemsOf(hyp.lines).map((i) => hypothesisLine(i.head)).join("\n") : "";
  return { question: stripMd(head.heading ?? ""), context: [bodyOf(head.lines), ...others].filter(Boolean).join("\n\n"), hypotheses };
}

const STATE_TONE: Record<string, string> = { confirmada: "green", confirmed: "green", descartada: "red", rejected: "red", abierta: "yellow", open: "yellow" };

/** A hypothesis item with its `→ paso N · state` ending as a coloured tag. */
function hypothesisLine(head: string): string {
  const line = head.replace(/(?<!\s)\s*→\s*(?:paso|step)\s*\d+\s*·([^·]+)$/i, (_, state: string) => {
    const tone = STATE_TONE[fold(state)] ?? "gray";
    return ` [${state.trim()}]{.${tone}}`;
  });
  return `- ${line}`;
}

const listBody = (nodes: BoardNode[]) => nodes.map((n) => afterHeading(n).map((p, i) => (i === 0 ? bodyOf(p.lines) : `#### ${p.heading}\n${bodyOf(p.lines)}`)).filter(Boolean).join("\n\n")).filter(Boolean).join("\n\n");
const headingOf = (n: BoardNode | undefined, fallback: string) => {
  const h = n && partsOf(noteText(n)).find((p) => p.heading !== null)?.heading;
  return h ? stripMd(h) : fallback;
};

const stepName = (n: BoardNode) => stripMd(partsOf(noteText(n)).find((p) => p.heading)?.heading ?? "").replace(/^\d+\.\s*/, "");

function routeOf(steps: BoardNode[]): string {
  return steps
    .map((n) => {
      const status = /\*\*(?:estado|status):\*\*\s*(\S.*)$/im.exec(noteText(n))?.[1].trim();
      const tail = status ? ` — ${status}` : "";
      return `1. **${stepName(n)}**${tail}`;
    })
    .join("\n");
}

const PLAN = /^plan:/i;

/** The plan board of the folder `doc` is in: an active board titled "Plan: …"; null for a plan board itself. */
export async function planBoardOf(doc: BoardDoc, boards: { list(): Promise<BoardSummary[]>; load(id: string): Promise<BoardDoc> }): Promise<BoardDoc | null> {
  if (PLAN.test(doc.title)) return null;
  const plan = (await boards.list().catch(() => [])).find((b) => isActiveBoard(b) && PLAN.test(b.title) && b.id !== doc.id);
  return plan ? boards.load(plan.id).catch(() => null) : null;
}

export interface StoryOptions {
  /** The folder's plan board, read when `doc` has no question, findings or decisions of its own. */
  plan?: BoardDoc | null;
  author?: string;
  now?: Date;
}

const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

type NotePicker = <K extends keyof Notes>(k: K) => Notes[K];

/** Reads each kind of note from `doc`, or from the plan board when `doc` has none of that kind. */
function notePicker(own: Notes, doc: BoardDoc, planBoard: BoardDoc | null | undefined): NotePicker {
  const planDoc = planBoard && planBoard.id !== doc.id ? planBoard : null;
  const plan = planDoc ? classify(readingOrder(planDoc, Object.values(presented(planDoc).nodes))) : null;
  return (k) => {
    const mine = own[k];
    const has = Array.isArray(mine) ? mine.length > 0 : !!mine;
    return has || !plan ? mine : plan[k];
  };
}

function addQuestion(story: Story, qNode: BoardNode | undefined, title: string) {
  if (!qNode) {
    if (/\?\s*$/.test(title)) story.question = title;
    return;
  }
  const q = questionOf(qNode);
  story.question = q.question;
  const same = fold(q.question).replace(/[¿?]/g, "") === fold(title).replace(/[¿?]/g, "");
  if (q.context) story.subtitle = stripMd(q.context.split("\n").find((l) => l.trim()) ?? "");
  const rest = q.context.split("\n").slice(1).join("\n").trim();
  const body = [rest, q.hypotheses && `#### Hipótesis\n${q.hypotheses}`].filter(Boolean).join("\n\n");
  const hypotheses = [rest, q.hypotheses].filter(Boolean).join("\n\n");
  if (!same || body) story.sections.push({ kind: "question", heading: same ? "Hipótesis de partida" : q.question, body: same ? hypotheses : body || undefined });
}

/** The unused view whose title the finding names best, or the first unused one when its evidence names the board. */
function viewFor(f: Finding, views: BoardNode[], titles: Map<string, string>, used: Set<string>, boardTitle: string): string | null {
  const text = `${f.statement} ${f.body} ${f.evidence}`;
  let best: { id: string; score: number } | null = null;
  for (const v of views) {
    if (used.has(v.id)) continue;
    const score = overlap(text, titles.get(v.id)!);
    if (score >= 0.5 && (!best || score > best.score)) best = { id: v.id, score };
  }
  if (best) return best.id;
  if (f.evidence && fold(f.evidence).includes(boardTitle)) return views.find((x) => !used.has(x.id))?.id ?? null;
  return null;
}

/** Adds a section per finding; returns the views the findings show. */
function addFindings(story: Story, notes: BoardNode[], views: BoardNode[], titles: Map<string, string>, boardTitle: string): Set<string> {
  const used = new Set<string>();
  const findings = notes.flatMap((n) => afterHeading(n).flatMap((p) => itemsOf(p.lines))).map(findingOf).filter((f) => f.statement);
  for (const f of findings) {
    const view = viewFor(f, views, titles, used, boardTitle);
    const section: Section = { kind: "finding", heading: f.statement };
    if (f.body) section.body = f.body;
    if (f.evidence) section.evidence = f.evidence;
    if (f.limits) section.limits = f.limits;
    if (view) {
      used.add(view);
      section.figures = [{ nodes: [view], caption: titles.get(view) }];
    }
    story.sections.push(section);
  }
  return used;
}

/** The note and the view an edge joins, in that order. */
function noteAndView(a: BoardNode | undefined, b: BoardNode | undefined): [BoardNode, BoardNode] | null {
  if (isLive(a) && b?.kind === "note") return [b, a];
  if (isLive(b) && a?.kind === "note") return [a, b];
  return null;
}

/** For each view the findings do not show, the text note an edge joins to it; a note goes to one view only. */
function linkedNotes(shown: BoardDoc, text: BoardNode[], used: Set<string>): Map<string, BoardNode> {
  const linked = new Map<string, BoardNode>();
  const notesUsed = new Set<string>();
  for (const e of Object.values(shown.edges)) {
    const pair = noteAndView(shown.nodes[e.from], shown.nodes[e.to]);
    if (!pair) continue;
    const [note, view] = pair;
    if (text.includes(note) && !used.has(view.id) && !linked.has(view.id) && !notesUsed.has(note.id)) {
      linked.set(view.id, note);
      notesUsed.add(note.id);
    }
  }
  return linked;
}

/** A text note as a section: its first heading as the heading, the rest as the body. */
function textSection(n: BoardNode): Section | null {
  const parts = partsOf(noteText(n));
  const first: Part | undefined = parts[0];
  const lead = first?.heading === null ? null : first;
  const heading = lead ? stripMd(lead.heading!) : "";
  const body = (lead ? parts.slice(1) : parts).reduce((acc, p, i) => acc + (i || lead ? "\n\n" : "") + (p.heading ? `#### ${p.heading}\n` : "") + bodyOf(p.lines), lead ? bodyOf(lead.lines) : "").trim();
  if (!heading && !body) return null;
  return { kind: "text", heading, ...(body ? { body } : {}) };
}

/** Views the findings did not show, each with its linked note, and text notes, in reading order. */
function addBody(story: Story, ordered: BoardNode[], text: BoardNode[], linked: Map<string, BoardNode>, titles: Map<string, string>, used: Set<string>) {
  const notesUsed = new Set([...linked.values()].map((n) => n.id));
  for (const n of ordered) {
    if (isLive(n)) {
      if (used.has(n.id)) continue;
      const note = linked.get(n.id);
      const figure: Figure = { nodes: [n.id], caption: titles.get(n.id) };
      story.sections.push({ kind: "figure", heading: titles.get(n.id)!, ...(note ? { body: noteText(note).trim() } : {}), figures: [figure] });
    } else if (text.includes(n) && !notesUsed.has(n.id)) {
      const section = textSection(n);
      if (section) story.sections.push(section);
    }
  }
}

const bullets = (lines: string[]) => lines.map((l) => `- ${l}`).join("\n");
const openLine = (head: string) => head.replace(/(?<!\s)\s*→\s*(?:paso|step)\s*\d+\s*(?:·(.+))?$/i, (_, who?: string) => (who ? ` *(${who.trim()})*` : ""));

/** Route, decisions, limits and what is left. */
function addClosing(story: Story, pick: NotePicker) {
  const steps = pick("steps");
  if (steps.length) story.sections.push({ kind: "text", heading: "Cómo lo abordamos", body: routeOf(steps) });
  const decisions = pick("decisions");
  if (decisions.length) story.sections.push({ kind: "decisions", heading: headingOf(decisions[0], "Decisiones"), body: listBody(decisions).replace(DATE, "") });
  const limits = pick("limits");
  if (limits.length) story.sections.push({ kind: "limits", heading: headingOf(limits[0], "Límites"), body: listBody(limits) });
  const next = pick("next");
  const open = pick("ops").flatMap((n) => afterHeading(n).flatMap((p) => itemsOf(p.lines))).filter((i) => !i.done);
  const pending = steps.filter((n) => /\{\.(gray|blue|purple)\}/.test(noteText(n))).map(stepName);
  const nextBody = [
    listBody(next),
    pending.length ? `#### Pasos pendientes\n${bullets(pending)}` : "",
    open.length ? `#### Preguntas para la operación\n${bullets(open.map((i) => openLine(i.head)))}` : "",
  ].filter(Boolean).join("\n\n");
  if (nextBody) story.sections.push({ kind: "next", heading: headingOf(next[0], "Próximos pasos"), body: nextBody });
}

/** The default story of `doc`: question, findings first with the views that support them, the rest in reading order, then decisions, limits and next steps. */
export function boardStory(doc: BoardDoc, opts: StoryOptions = {}): Story {
  const shown = presented(doc);
  const ordered = readingOrder(doc, Object.values(shown.nodes));
  const own = classify(ordered);
  const pick = notePicker(own, doc, opts.plan);

  const title = doc.title.replace(/^plan:\s*/i, "").trim() || "Sin título";
  const story: Story = { title, date: isoDay(opts.now ?? new Date()), sections: [] };
  if (opts.author) story.author = opts.author;
  addQuestion(story, pick("question"), title);

  const views = ordered.filter(isLive);
  const titles = new Map(views.map((v) => [v.id, nodeLabel(doc, v.id)]));
  const used = addFindings(story, pick("findings"), views, titles, fold(title));
  addBody(story, ordered, own.text, linkedNotes(shown, own.text, used), titles, used);
  addClosing(story, pick);
  return story;
}

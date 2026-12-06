// A story as slides, a long-form web page or a print report: single HTML files with fonts and figures inline.
import TOKENS_CSS from "../tokens.css?raw";
import { tokensOf } from "../theme";
import { figureKey, SANS, SERIF, type StoryAssets, type StoryPicture } from "./assets";
import { esc, lineHtml, markdownHtml } from "./markdown";
import type { Figure, Section, Story } from "./story";

const DAY = tokensOf(TOKENS_CSS, ":root");
const NIGHT = tokensOf(TOKENS_CSS, '[data-theme="night"]');

const VARS = `--ink:${DAY.text};--ink-2:${DAY["text-2"]};--ink-3:${DAY["text-3"]};--paper:${DAY.page};--panel:${DAY.panel};--surface:${DAY.surface};--line:${DAY.border};--line-2:${DAY["border-strong"]};--accent:${DAY.accent};--accent-ink:${DAY["accent-text"]};--ok:${DAY["ok-text"]};--danger:${DAY.danger};--night:${NIGHT.page};--night-ink:${NIGHT.text};--night-2:${NIGHT["text-2"]};--night-3:${NIGHT["text-3"]};--night-line:${NIGHT.border};--night-accent:${NIGHT.accent};--serif:"${SERIF}",Georgia,serif;--sans:"${SANS}","Gill Sans",sans-serif`;

/** Note colour spans as quiet labels; the same hues the notes use, toned down for print. */
const TAGS = `.tag{display:inline-block;padding:.06em .5em .1em;border-radius:999px;font-size:.82em;font-weight:500;line-height:1.3;white-space:nowrap;background:rgba(19,39,61,.07);color:var(--ink-2)}
.tone-green{background:rgba(63,143,90,.13);color:#2f6f45}.tone-blue{background:rgba(31,95,168,.11);color:#1f5fa8}.tone-yellow{background:rgba(224,138,40,.16);color:#8a4f0b}.tone-red{background:rgba(190,74,58,.12);color:#a33d2f}.tone-purple{background:rgba(110,80,160,.12);color:#5b4596}
.dark .tag{background:rgba(232,239,247,.1);color:var(--night-ink)}`;

const PROSE = `.prose>*+*{margin-top:.8em}.prose h3,.prose h4,.prose h5{font-family:var(--sans);font-weight:700;font-size:.78em;letter-spacing:.12em;text-transform:uppercase;color:var(--ink-3);margin-top:1.6em}
.prose h3+*,.prose h4+*,.prose h5+*{margin-top:.5em}
.prose ul,.prose ol{padding-left:1.25em}.prose li+li{margin-top:.35em}.prose li::marker{color:var(--accent)}.prose ol li::marker{font-family:var(--serif);font-weight:600}
.prose ul.tasks{padding-left:1.25em}.prose li.task{list-style:none;margin-left:-1.25em;display:flex;gap:.6em;align-items:baseline}.prose li.task.done{color:var(--ink-3)}
.box{flex:none;width:.72em;height:.72em;border:1.5px solid currentColor;border-radius:.18em;transform:translateY(.06em);opacity:.7}.box.done{background:currentColor}
.prose code{font-family:ui-monospace,Menlo,monospace;font-size:.86em;padding:.08em .32em;border-radius:4px;background:rgba(19,39,61,.06)}
.prose pre{padding:1em 1.2em;border-radius:10px;background:var(--panel);overflow:auto;font-size:.82em;line-height:1.5}.prose pre code{background:none;padding:0}
.prose blockquote{padding-left:1em;font-family:var(--serif);font-style:italic;color:var(--ink-2)}
.prose hr{border:0;border-top:1px solid var(--line)}
.prose a{color:inherit;text-decoration-thickness:1px;text-underline-offset:.2em}
.prose .table{overflow-x:auto}.prose table{border-collapse:collapse;font-size:.9em;font-variant-numeric:lining-nums tabular-nums}.prose th{text-align:left;font-weight:700;border-bottom:1.5px solid var(--ink)}.prose th,.prose td{padding:.4em .9em .4em 0}.prose td{border-bottom:1px solid var(--line)}
${TAGS}`;

const LONG_DATE = new Intl.DateTimeFormat("es", { day: "numeric", month: "long", year: "numeric" });

export function storyDate(iso: string | undefined): string {
  const m = iso && /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  return m ? LONG_DATE.format(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : "";
}

/** The picture fills the box it is given and keeps its proportions. */
function art(p: StoryPicture | undefined, label: string): string {
  if (!p) return "";
  const attrs = ` role="img" aria-label="${esc(label)}" preserveAspectRatio="xMidYMid meet" style="aspect-ratio:${Math.round(p.width)}/${Math.round(p.height)}"`;
  return p.svg.replace(/^<svg([^>]*?) width="[^"]*" height="[^"]*"/, (_, rest: string) => `<svg${rest}${attrs}`);
}

const plain = (s: string) => s.replace(/[*_`~]/g, "").replace(/\[([^[\]]*)\]\{[^}]*\}/g, "$1");

function head(title: string, css: string, fontCss: string): string {
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="generator" content="Trama"><title>${esc(plain(title))}</title><style>${fontCss}</style><style>${css}</style></head>`;
}

const pad = (n: number) => String(n).padStart(2, "0");
const proseDiv = (html: string) => (html ? `<div class="prose">${html}</div>` : "");
const dekHtml = (subtitle: string | undefined) => (subtitle ? `<p class="dek">${lineHtml(subtitle)}</p>` : "");
const headingItems = (sections: Section[]) => sections.map((s) => `<li>${lineHtml(s.heading)}</li>`).join("");
const isQuestion = (heading: string) => /\?\s*$/.test(heading);
const askKicker = (heading: string) => (isQuestion(heading) ? "La pregunta" : "Punto de partida");

/* ---------- Slides ---------- */

const SLIDES_CSS = `:root{${VARS}}
*{box-sizing:border-box;margin:0}
html,body{height:100%;background:#0a1422}
body{overflow:hidden;font-family:var(--sans);color:var(--ink);-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.deck{position:absolute;left:50%;top:50%;width:1600px;height:900px;margin:-450px 0 0 -800px;transform:scale(var(--scale,1));transform-origin:50% 50%}
.slide{--fit:1;position:absolute;inset:0;display:flex;flex-direction:column;padding:92px 120px 120px;background:var(--paper);overflow:hidden;visibility:hidden}
.slide.on{visibility:visible}
.fit{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden}
.panel{background:var(--panel)}
.dark{background:var(--night);color:var(--night-ink)}
.kicker{font:700 16px/1.2 var(--sans);letter-spacing:.18em;text-transform:uppercase;font-variant-numeric:lining-nums;color:var(--accent-ink)}
.dark .kicker{color:var(--night-accent)}
.furn{position:absolute;left:120px;right:120px;bottom:52px;display:flex;justify-content:space-between;gap:48px;font:500 15px/1 var(--sans);letter-spacing:.14em;text-transform:uppercase;color:var(--ink-3)}
.furn span:first-child{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.furn{font-variant-numeric:lining-nums}.furn .n{font-variant-numeric:lining-nums tabular-nums;letter-spacing:.08em}
.dark .furn{color:var(--night-3)}
h1,h2{font-family:var(--serif);font-weight:500;text-wrap:balance}
.prose{font-size:calc(var(--fit)*26px);line-height:1.45;color:var(--ink-2)}
.dark .prose{color:var(--night-2)}.dark .prose li::marker{color:var(--night-accent)}
.art{flex:1;min-height:0;min-width:0;display:flex}
.art svg{display:block;width:100%;height:100%}
.cover{padding:96px 120px 92px}
.cover .top{display:flex;justify-content:space-between;align-items:baseline}
.cover .top .when{font:500 18px/1.2 var(--sans);letter-spacing:.08em;color:var(--night-3)}
.cover .fit{justify-content:flex-end}
.cover h1{font-size:calc(var(--fit)*108px);line-height:1;letter-spacing:-.022em;max-width:12em}
.cover .dek{margin-top:40px;max-width:30em;font:400 calc(var(--fit)*34px)/1.36 var(--serif);color:var(--night-2);text-wrap:pretty}
.cover .sign{display:flex;align-items:center;gap:28px;margin-top:64px;font:500 19px/1 var(--sans);letter-spacing:.06em;color:var(--night-3)}
.cover .sign::before{content:"";width:72px;height:3px;background:var(--night-accent)}
.statement .fit{justify-content:center}
.statement h2{margin-top:36px;font-size:calc(var(--fit)*76px);line-height:1.06;letter-spacing:-.016em;max-width:15em}
.statement .prose{margin-top:56px;max-width:44em;font-size:calc(var(--fit)*30px)}.statement .prose ul{list-style:none;padding:0}.statement .prose li{padding:18px 0;border-top:1px solid var(--line)}.statement .prose li+li{margin-top:0}
.finding .fit{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,7fr);grid-template-rows:minmax(0,1fr);gap:80px}
.finding.solo .fit{display:flex;justify-content:center}
.finding .say{display:flex;flex-direction:column;min-height:0}
.finding h2{margin-top:30px;font-size:calc(var(--fit)*52px);line-height:1.1;letter-spacing:-.01em}
.finding.solo h2{font-size:calc(var(--fit)*76px);line-height:1.06;max-width:15em}
.finding .prose{margin-top:30px;font-size:calc(var(--fit)*24px)}
.finding.solo .prose{max-width:38em}
.facts{margin-top:auto;padding-top:28px;display:grid;gap:16px;font:400 calc(var(--fit)*20px)/1.45 var(--sans);font-variant-numeric:lining-nums;color:var(--ink-3)}
.facts b{display:block;margin-bottom:2px;font-size:13px;font-weight:700;letter-spacing:.16em;text-transform:uppercase;color:var(--ink-2)}
.facts div{padding-top:14px;border-top:1px solid var(--line)}
.finding.solo .facts{margin-top:56px;grid-template-columns:1fr 1fr;gap:48px;max-width:68em}
.figure{padding-top:76px}
.figure .head{display:flex;justify-content:space-between;align-items:flex-end;gap:72px}
.figure h2{margin-top:16px;font-size:calc(var(--fit)*44px);line-height:1.1;max-width:18em}
.figure .head .prose{flex:none;width:30em;font-size:calc(var(--fit)*20px)}
.figure .art{margin-top:40px}
.split .fit{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,7fr);gap:96px;align-content:center}
.split h2{margin-top:28px;font-size:calc(var(--fit)*58px);line-height:1.08}
.split .prose{padding-top:58px}
.quote .fit{justify-content:center}
.quote p.say{font:400 calc(var(--fit)*60px)/1.18 var(--serif);max-width:20em;text-wrap:balance}
.divider .fit{justify-content:center}
.divider h2{font-size:calc(var(--fit)*92px);line-height:1.02;max-width:13em}
.list .fit{display:grid;grid-template-columns:minmax(0,4fr) minmax(0,8fr);gap:96px;align-content:center}
.list h2{margin-top:24px;font-size:calc(var(--fit)*58px);line-height:1.08}
.list .prose{font-size:calc(var(--fit)*28px);line-height:1.4}
.slide .rows ul,.slide .rows ol{list-style:none;padding:0}.slide .rows li{padding:20px 0;border-top:1px solid var(--line)}.slide .rows li:last-child{border-bottom:1px solid var(--line)}.slide .rows li+li{margin-top:0}.slide .rows li.task{margin-left:0}
.groups{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);gap:80px}
.slide .groups>*+*{margin-top:0}.groups h3,.groups h4,.groups h5{margin-top:0!important}
.close h2{margin-top:24px;font-size:calc(var(--fit)*64px);line-height:1.06;max-width:18em}
.close .groups{margin-top:64px;font-size:calc(var(--fit)*27px)}
.slide.close .rows li{border-color:var(--night-line)}
.close .prose h3,.close .prose h4,.close .prose h5{color:var(--night-3)}
.sumslide ol.sum{margin-top:56px;padding:0;list-style:none;counter-reset:s;display:grid;gap:30px;max-width:58em}
.sumslide ol.sum li{counter-increment:s;display:grid;grid-template-columns:80px 1fr;padding-top:26px;border-top:1px solid var(--line);font:400 calc(var(--fit)*36px)/1.22 var(--serif)}
.sumslide ol.sum li::before{content:counter(s,decimal-leading-zero);font:600 20px/1.9 var(--sans);letter-spacing:.1em;font-variant-numeric:lining-nums;color:var(--accent-ink)}
.sumslide .fit{justify-content:center}.sumslide h2{margin-top:24px;font-size:calc(var(--fit)*52px);line-height:1.1;max-width:22em}
.bar{position:fixed;left:0;bottom:0;height:3px;background:var(--accent);transition:width .25s ease}
@page{size:1600px 900px;margin:0}
@media print{html,body{height:auto;overflow:visible;background:none}.deck{position:static;margin:0;transform:none;height:auto}.slide{position:relative;height:900px;visibility:visible;break-after:page}.bar{display:none}}`;

const SLIDES_JS = `(()=>{const d=document.querySelector(".deck"),s=[...d.querySelectorAll(".slide")],bar=document.querySelector(".bar");let i=0;
const size=()=>d.style.setProperty("--scale",Math.min(innerWidth/1600,innerHeight/900));
const go=n=>{i=Math.max(0,Math.min(s.length-1,n));s.forEach((e,j)=>e.classList.toggle("on",j===i));bar.style.width=(i+1)/s.length*100+"%";try{history.replaceState(null,"","#"+(i+1))}catch{}};
const fit=()=>s.forEach(e=>{const b=e.querySelector(".fit");if(!b)return;let f=1;e.style.setProperty("--fit",f);while(b.scrollHeight>b.clientHeight+4&&f>.5){f-=.04;e.style.setProperty("--fit",f.toFixed(2))}});
addEventListener("resize",size);addEventListener("hashchange",()=>{const n=(parseInt(location.hash.slice(1),10)||1)-1;if(n!==i)go(n)});
addEventListener("keydown",e=>{if(e.metaKey||e.ctrlKey||e.altKey)return;const k=e.key;if(k==="Enter"&&e.target.closest?.("a"))return;if(["ArrowRight","ArrowDown","PageDown"," ","Enter"].includes(k)){go(i+1);e.preventDefault()}else if(["ArrowLeft","ArrowUp","PageUp","Backspace"].includes(k)){go(i-1);e.preventDefault()}else if(k==="Home")go(0);else if(k==="End")go(s.length-1)});
d.addEventListener("click",e=>{if(e.target.closest("a"))return;const r=d.getBoundingClientRect();go(e.clientX<r.left+r.width/3?i-1:i+1)});
let x0=null;addEventListener("touchstart",e=>{x0=e.touches[0].clientX},{passive:true});addEventListener("touchend",e=>{if(x0===null)return;const dx=e.changedTouches[0].clientX-x0;if(Math.abs(dx)>40)go(dx<0?i+1:i-1);x0=null});
size();go((parseInt(location.hash.slice(1),10)||1)-1);(document.fonts?document.fonts.ready:Promise.resolve()).then(fit)})();`;

interface Slide {
  cls: string;
  html: string;
}

function pictureOf(assets: StoryAssets, f: Figure | undefined): StoryPicture | undefined {
  return f && assets.pictures.get(figureKey(f));
}

function factsHtml(s: Section): string {
  const parts = [s.evidence && `<div><b>Evidencia</b>${lineHtml(s.evidence)}</div>`, s.limits && `<div><b>Límite</b>${lineHtml(s.limits)}</div>`].filter(Boolean);
  return parts.length ? `<div class="facts">${parts.join("")}</div>` : "";
}

/** The body cut at its `####` headings, each part a column. */
function groupsHtml(body: string | undefined): string {
  const parts = (body ?? "").split(/\n(?=#{3,5}\s)/).map((p) => p.trim()).filter(Boolean);
  const columns = parts.map((p) => `<div>${markdownHtml(p)}</div>`).join("");
  return `<div class="groups rows prose">${columns}</div>`;
}

const isLong = (body: string | undefined) => (body ?? "").length > 420 || (body ?? "").split("\n").filter((l) => l.trim()).length > 6;

/** What every slide of a section draws from. */
interface SlideParts {
  s: Section;
  h: string;
  body: string;
  pic: StoryPicture | undefined;
  figure: Figure | undefined;
}

const figureArt = ({ s, pic, figure }: SlideParts) => `<div class="art">${art(pic, plain(figure?.caption || s.heading))}</div>`;

function findingSlides(p: SlideParts, k: { finding: number; findings: number }): Slide[] {
  const say = `<p class="kicker">Hallazgo ${k.finding} de ${k.findings}</p><h2>${p.h}</h2>${proseDiv(p.body)}${factsHtml(p.s)}`;
  if (!p.pic) return [{ cls: "finding solo", html: say }];
  return [{ cls: "finding", html: `<div class="say">${say}</div>${figureArt(p)}` }];
}

function textSlides({ s, h, body }: SlideParts): Slide[] {
  if (h && body) return [{ cls: "split", html: `<div><h2>${h}</h2></div><div class="prose">${body}</div>` }];
  if (h) return [{ cls: "divider", html: `<h2>${h}</h2>` }];
  const text = s.body ?? "";
  if (text.length < 260 && !/\n[^\S\n]*[-*\d]/.test(text) && text.trim().split(/\n[^\S\n]*\n/).length === 1) return [{ cls: "quote", html: `<p class="say">${lineHtml(s.body ?? "")}</p>` }];
  return [{ cls: "list one", html: `<div class="prose">${body}</div>` }];
}

function figureSlides(p: SlideParts): Slide[] {
  const { s, h, body, figure } = p;
  if (!p.pic) return textSlides(p);
  const note = body && !isLong(s.body) ? `<div class="prose">${body}</div>` : "";
  const kicker = esc(plain(figure?.caption && figure.caption !== s.heading ? figure.caption : "Figura"));
  const slides: Slide[] = [{ cls: "figure panel", html: `<div class="head"><div><p class="kicker">${kicker}</p><h2>${h}</h2></div>${note}</div>${figureArt(p)}` }];
  if (body && !note) slides.push({ cls: "split", html: `<div><p class="kicker">Lectura</p><h2>${h}</h2></div><div class="prose">${body}</div>` });
  return slides;
}

function sectionSlides(s: Section, k: { finding: number; findings: number }, assets: StoryAssets): Slide[] {
  const figure = s.figures?.find((f) => assets.pictures.has(figureKey(f)));
  const p: SlideParts = { s, h: s.heading ? lineHtml(s.heading) : "", body: markdownHtml(s.body), pic: pictureOf(assets, figure), figure };
  switch (s.kind) {
    case "question":
      return [{ cls: "statement", html: `<p class="kicker">${askKicker(s.heading)}</p><h2>${p.h}</h2>${proseDiv(p.body)}` }];
    case "finding":
      return findingSlides(p, k);
    case "figure":
    case "text":
      return figureSlides(p);
    case "decisions":
    case "limits": {
      const label = s.kind === "decisions" ? "Decisiones" : "Límites";
      const kicker = plain(s.heading) === label ? "" : `<p class="kicker">${label}</p>`;
      return [{ cls: "list", html: `<div>${kicker}<h2>${p.h || label}</h2></div><div class="prose rows">${p.body}</div>` }];
    }
    case "next":
    case "closing": {
      const label = s.kind === "next" ? "Lo que sigue" : "Cierre";
      return [{ cls: "close dark", html: `<p class="kicker">${label}</p><h2>${p.h}</h2>${s.body ? groupsHtml(s.body) : ""}` }];
    }
  }
}

/** The story as a 16:9 deck: arrows, space, click or swipe move between slides; printing gives one slide per page. */
export function storySlides(story: Story, assets: StoryAssets): string {
  const date = storyDate(story.date);
  const sign = ["Hecho con Trama", story.author].filter(Boolean).map((x) => esc(x!)).join(" · ");
  const slides: Slide[] = [
    {
      cls: "cover dark",
      html: `<div class="top"><p class="kicker">Informe de análisis</p><p class="when">${esc(date)}</p></div><div class="fit"><h1>${lineHtml(story.title)}</h1>${dekHtml(story.subtitle)}<p class="sign">${sign}</p></div>`,
    },
  ];
  const findings = story.sections.filter((s) => s.kind === "finding").length;
  let finding = 0;
  const hasQuestionSection = story.sections.some((s) => s.kind === "question");
  if (story.question && !hasQuestionSection && plain(story.question).toLowerCase() !== plain(story.title).toLowerCase()) {
    slides.push({ cls: "statement", html: `<p class="kicker">La pregunta</p><h2>${lineHtml(story.question)}</h2>` });
  }
  const summary = (): Slide => ({
    cls: "sumslide",
    html: `<p class="kicker">En resumen</p><h2>${lineHtml(story.question || story.title)}</h2><ol class="sum">${headingItems(story.sections.filter((s) => s.kind === "finding"))}</ol>`,
  });
  const tail = new Set(["decisions", "limits", "next", "closing"]);
  let summed = findings < 2;
  for (const s of story.sections) {
    if (!summed && tail.has(s.kind)) {
      slides.push(summary());
      summed = true;
    }
    if (s.kind === "finding") finding++;
    slides.push(...sectionSlides(s, { finding, findings }, assets));
  }
  if (!summed) slides.push(summary());
  const total = slides.length;
  const body = slides
    .map((s, i) => {
      const inner = s.cls.startsWith("cover") ? s.html : `<div class="fit">${s.html}</div>`;
      const furn = i === 0 ? "" : `<footer class="furn"><span>${esc(plain(story.title))}</span><span class="n">${pad(i + 1)} / ${pad(total)}</span></footer>`;
      return `<section class="slide ${s.cls}" aria-label="Diapositiva ${i + 1} de ${total}">${inner}${furn}</section>`;
    })
    .join("");
  return `${head(story.title, SLIDES_CSS + PROSE, assets.fontCss)}<body><main class="deck">${body}</main><div class="bar"></div><script>${SLIDES_JS}</script></body></html>`;
}

/* ---------- Article (web page and report) ---------- */

interface Entry {
  id: string;
  label: string;
}

function askSection(s: Section, id: string, h: string): string {
  return `<section class="ask" id="${id}"><p class="kicker">${askKicker(s.heading)}</p><p class="ask-q">${h}</p>${proseDiv(markdownHtml(s.body))}</section>`;
}

function findingArticle(s: Section, id: string, h: string, kicker: string, figures: string): string {
  const facts = [s.evidence && `<div><dt>Evidencia</dt><dd>${lineHtml(s.evidence)}</dd></div>`, s.limits && `<div><dt>Límite</dt><dd>${lineHtml(s.limits)}</dd></div>`].filter(Boolean).join("");
  const dl = facts ? `<dl class="facts">${facts}</dl>` : "";
  return `<article class="finding" id="${id}"><header class="keep"><p class="kicker">${kicker}</p><h3>${h}</h3>${proseDiv(markdownHtml(s.body))}</header>${figures}${dl}</article>`;
}

function sectionClass(kind: Section["kind"]): string {
  if (kind === "next" || kind === "closing") return "sec end";
  if (kind === "limits") return "sec muted";
  return "sec";
}

function otherSection(s: Section, id: string, h: string, figures: string): string {
  const [first, ...rest] = (s.body ?? "").split(/\n(?=#{3,5}\s)/).map((x) => x.trim()).filter(Boolean);
  const lead = first && first.length < 900 ? `<div class="prose">${markdownHtml(first)}</div>` : "";
  const more = (lead ? rest : [first, ...rest]).filter(Boolean).map((x) => `<div class="prose keep">${markdownHtml(x)}</div>`).join("");
  const title = h ? `<h2>${h}</h2>` : "";
  return `<section class="${sectionClass(s.kind)}" id="${id}"><div class="keep">${title}${lead}</div>${more}${figures}</section>`;
}

/** The sections as article HTML, with the entries a table of contents lists. */
function articleBody(story: Story, assets: StoryAssets): { html: string; toc: Entry[] } {
  const toc: Entry[] = [];
  let figureN = 0;
  let html = "";
  const fig = (f: Figure | undefined, fallback: string) => {
    const p = pictureOf(assets, f);
    if (!p || !f) return "";
    figureN++;
    const caption = f.caption || fallback;
    const text = caption ? ` ${lineHtml(caption)}` : "";
    return `<figure class="fig"><div class="art" style="--w:${Math.round(p.width)}px">${art(p, plain(caption))}</div><figcaption><span class="fig-n">Figura ${figureN}</span>${text}</figcaption></figure>`;
  };
  const figures = (s: Section) => (s.figures ?? []).map((f) => fig(f, s.heading)).join("");
  const findings = story.sections.filter((s) => s.kind === "finding").length;
  const ofTotal = findings > 1 ? ` de ${findings}` : "";
  let finding = 0;
  let inFindings = false;
  story.sections.forEach((s, i) => {
    const id = `s${i + 1}`;
    const h = s.heading ? lineHtml(s.heading) : "";
    if (s.kind !== "finding" && inFindings) {
      html += "</section>";
      inFindings = false;
    }
    if (s.kind === "question") {
      html += askSection(s, id, h);
      toc.push({ id, label: isQuestion(s.heading) ? "La pregunta" : plain(s.heading) });
    } else if (s.kind === "finding") {
      finding++;
      if (!inFindings) {
        const group = toc.some((entry) => entry.id === "hallazgos") ? `hallazgos-${id}` : "hallazgos";
        html += `<section class="findings" id="${group}"><h2>Lo que encontramos</h2>`;
        toc.push({ id: group, label: "Lo que encontramos" });
        inFindings = true;
      }
      html += findingArticle(s, id, h, `Hallazgo ${finding}${ofTotal}`, figures(s));
    } else {
      html += otherSection(s, id, h, figures(s));
      if (h) toc.push({ id, label: plain(s.heading) });
    }
  });
  if (inFindings) html += "</section>";
  return { html, toc };
}

const tocItems = (toc: Entry[]) => toc.map((t) => `<li><a href="#${t.id}">${esc(t.label)}</a></li>`).join("");

function colophonHtml(title: string, date: string): string {
  const when = date ? ` · ${esc(date)}` : "";
  return `<footer class="colophon">${esc(plain(title))}${when} · Hecho con Trama</footer>`;
}

const ARTICLE_CSS = `.kicker{font:700 .74rem/1.3 var(--sans);letter-spacing:.18em;text-transform:uppercase;font-variant-numeric:lining-nums;color:var(--accent-ink)}
.fig-n,.facts,.byline,.toc li::before{font-variant-numeric:lining-nums}
.story h1,.story h2,.story h3{font-family:var(--serif);font-weight:500;text-wrap:balance}
.masthead .dek{font-family:var(--serif);color:var(--ink-2);text-wrap:pretty}
.byline{display:flex;flex-wrap:wrap;gap:.3em 1.4em;color:var(--ink-3);font-size:.95rem}
.byline span+span::before{content:"·";margin-right:1.4em;color:var(--line-2)}
.ask{border-top:1px solid var(--line);border-bottom:1px solid var(--line)}
.ask-q{font-family:var(--serif);font-weight:500;color:var(--ink);text-wrap:balance}
.toc ol{list-style:none;padding:0;counter-reset:t}
.toc li{counter-increment:t;display:grid;grid-template-columns:2.6em 1fr;align-items:baseline;padding:.5em 0;border-bottom:1px solid var(--line)}
.toc li::before{content:counter(t,decimal-leading-zero);font:500 .8rem var(--sans);letter-spacing:.08em;color:var(--accent-ink)}
.toc a{text-decoration:none;color:var(--ink)}
.summary ol{padding-left:1.4em}.summary li::marker{font-family:var(--serif);color:var(--accent);font-weight:600}
.finding h3{color:var(--ink)}
.facts{display:grid;grid-template-columns:1fr 1fr;gap:1em 2em;color:var(--ink-3)}
.facts div{padding-top:.7em;border-top:1px solid var(--line)}
.facts dt{font:700 .7rem/1.4 var(--sans);letter-spacing:.16em;text-transform:uppercase;color:var(--ink-2)}
.facts dd{margin:.25em 0 0}
.fig .art{margin-inline:auto;max-width:min(100%,calc(var(--w)*1.45))}
.keep{break-inside:avoid}
.keep>.prose,.sec>.prose{margin-top:.9em}
.fig svg{display:block;width:100%;height:auto}
.fig figcaption{margin-top:.6em;text-align:center;color:var(--ink-3);font-size:.9rem}
.fig-n{font-weight:700;font-size:.72rem;letter-spacing:.16em;text-transform:uppercase;color:var(--ink-2);margin-right:.5em}
.sec.muted .prose{color:var(--ink-2)}
.colophon{color:var(--ink-3)}`;

const PAGE_CSS = `:root{${VARS}}
*{box-sizing:border-box;margin:0}
html{-webkit-text-size-adjust:100%;scroll-behavior:smooth}
body{background:var(--paper);color:var(--ink);font:400 1.1875rem/1.6 var(--sans);-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
.story{--measure:38rem;--wide:68rem;padding:0 clamp(20px,5vw,64px)}
.col{max-width:var(--measure);margin-inline:auto}
.masthead{padding:clamp(56px,10vw,128px) 0 clamp(40px,6vw,72px)}
.masthead h1{margin-top:28px;font-size:clamp(2.6rem,6.4vw,4.75rem);line-height:1.02;letter-spacing:-.02em}
.masthead .dek{margin-top:24px;font-size:clamp(1.3rem,2.4vw,1.6rem);line-height:1.4}
.byline{margin-top:36px;padding-top:18px;border-top:1px solid var(--line)}
.masthead,.ask,.toc,.summary,.sec>.keep,.sec>.prose,.findings>h2,.finding>*:not(.fig),.colophon{max-width:var(--measure);margin-inline:auto}

.ask{padding:40px 0;margin-bottom:24px}
.ask .kicker{margin-bottom:14px}
.ask-q{font-size:clamp(1.6rem,3.2vw,2.15rem);line-height:1.22}
.ask .prose{margin-top:22px;color:var(--ink-2)}
.toc,.summary{margin-top:48px}
.toc h2,.summary h2{font:700 .74rem/1.3 var(--sans)!important;letter-spacing:.18em;text-transform:uppercase;color:var(--ink-3);margin-bottom:14px}
.summary li{font-family:var(--serif);font-size:1.3rem;line-height:1.35}.summary li+li{margin-top:.5em}
.findings,.sec{margin-top:clamp(72px,9vw,120px)}
.story h2{font-size:clamp(1.9rem,3.6vw,2.6rem);line-height:1.1;letter-spacing:-.012em}
.finding{margin-top:56px}
.findings>h2+.finding{margin-top:40px}
.finding h3{margin-top:12px;font-size:clamp(1.45rem,2.6vw,1.8rem);line-height:1.2}
.finding .prose{margin-top:16px}
.finding .facts{margin-top:28px;font-size:.98rem}
.sec .prose{margin-top:20px}
.fig{max-width:var(--wide);margin:40px auto 0}
.sec.end{padding-top:48px;border-top:3px solid var(--ink)}
.colophon{margin-top:clamp(80px,10vw,140px);padding:24px 0 64px;border-top:1px solid var(--line);font-size:.92rem}
@media print{body{font-size:11pt}.toc{display:none}.fig,.finding .facts{break-inside:avoid}.story h2,.story h3{break-after:avoid}}`;

/** The story as one long article page that reads on a phone and a desktop. */
export function storyPage(story: Story, assets: StoryAssets): string {
  const { html, toc } = articleBody(story, assets);
  const date = storyDate(story.date);
  const by = [story.author, date, "Hecho con Trama"].filter(Boolean).map((x) => `<span>${esc(x!)}</span>`).join("");
  const findings = story.sections.filter((s) => s.kind === "finding");
  const links = findings.map((s) => `<li><a href="#s${story.sections.indexOf(s) + 1}" style="color:inherit;text-decoration:none">${lineHtml(s.heading)}</a></li>`).join("");
  const summary = findings.length > 1 ? `<nav class="summary" aria-label="En resumen"><h2>En resumen</h2><ol>${links}</ol></nav>` : "";
  const contents = toc.length >= 5 ? `<nav class="toc" aria-label="Contenido"><h2>Contenido</h2><ol>${tocItems(toc)}</ol></nav>` : "";
  const ask = !story.sections.some((s) => s.kind === "question") && story.question && plain(story.question).toLowerCase() !== plain(story.title).toLowerCase() ? `<section class="ask"><p class="kicker">La pregunta</p><p class="ask-q">${lineHtml(story.question)}</p></section>` : "";
  const css = `${PAGE_CSS}${ARTICLE_CSS}${PROSE}@media (max-width:640px){body{font-size:1.0625rem}.facts{grid-template-columns:1fr}.fig figcaption{text-align:left}}`;
  return `${head(story.title, css, assets.fontCss)}<body><div class="story"><header class="masthead"><p class="kicker">Informe de análisis</p><h1>${lineHtml(story.title)}</h1>${dekHtml(story.subtitle)}<p class="byline">${by}</p></header>${ask}${summary}${contents}${html}${colophonHtml(story.title, date)}</div></body></html>`;
}

/* ---------- Report ---------- */

const REPORT_CSS = `.report{${VARS};color:var(--ink);font:400 10.5pt/1.55 var(--sans);-webkit-font-smoothing:antialiased;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.report *{box-sizing:border-box;margin:0}
.report .title-page{display:flex;flex-direction:column;height:248mm;break-after:page}
.report .title-page .top{display:flex;justify-content:space-between;align-items:baseline;padding-bottom:5mm;border-bottom:.6pt solid var(--line-2)}
.report .title-page .when{font-size:9.5pt;color:var(--ink-3)}
.report .title-page .mid{margin-top:58mm}
.report .title-page h1{font-size:34pt;line-height:1.04;letter-spacing:-.018em}
.report .title-page .dek{margin-top:7mm;font:400 14pt/1.4 var(--serif);color:var(--ink-2);max-width:30em}
.report .title-page .ask{margin-top:14mm;padding:6mm 0;border-top:.6pt solid var(--line);border-bottom:0}
.report .title-page .ask .kicker{margin-bottom:2.5mm}
.report .title-page .ask-q{font-size:15pt;line-height:1.3}
.report .title-page .foot{margin-top:auto;display:flex;justify-content:space-between;align-items:center;font-size:9pt;color:var(--ink-3)}
.report .title-page .foot::before{content:"";width:16mm;height:1.6pt;background:var(--accent)}
.report .kicker{font-size:7.5pt}
.report .summary{break-after:page}
.report .story .summary h2,.report .story .toc h2{font:700 7.5pt/1.3 var(--sans);letter-spacing:.18em;text-transform:uppercase;color:var(--ink-3);margin-bottom:4mm}
.report .summary ol{margin-top:2mm}
.report .summary li{font:400 14pt/1.35 var(--serif)}.report .summary li+li{margin-top:3.5mm}
.report .toc{margin-top:14mm}
.report .toc li{font-size:10.5pt}
.report .story h2{font-size:20pt;line-height:1.12;letter-spacing:-.01em}
.report .findings,.report .sec{margin-top:12mm}
.report .findings>h2,.report .sec>h2{break-after:avoid}
.report .ask{padding:6mm 0}
.report .ask-q{font-size:15pt;line-height:1.3}
.report .ask .prose{margin-top:3mm}
.report .finding{margin-top:9mm}
.report .finding h3{margin-top:2mm;font-size:14pt;line-height:1.25;break-after:avoid}
.report .finding .prose{margin-top:3mm}
.report .finding .facts{margin-top:5mm;font-size:9pt;break-inside:avoid}
.report .facts dt{font-size:6.5pt}
.report .sec .prose{margin-top:3mm}
.report .fig{margin-top:6mm;break-inside:avoid}
.report .fig .art{max-width:min(100%,var(--w))}
.report .fig svg{max-height:150mm}
.report .fig figcaption{font-size:8.5pt}
.report .fig-n{font-size:6.5pt}
.report .prose h3,.report .prose h4{break-after:avoid}
.report .prose li,.report .prose tr{break-inside:avoid}
.report .sec.end{padding-top:6mm;border-top:1.6pt solid var(--ink)}
.report .colophon{margin-top:14mm;padding-top:4mm;border-top:.6pt solid var(--line);font-size:8.5pt}`;

const REPORT_SCREEN = `body{background:#e9e8e3;margin:0}
.report{width:210mm;min-height:297mm;margin:24px auto;padding:22mm 20mm 24mm 22mm;background:#fff;box-shadow:0 1px 3px rgba(19,39,61,.12)}
@media print{body{background:none}.report{width:auto;min-height:0;margin:0;padding:0;box-shadow:none}}`;

/** The pieces of the print report: page rules and fonts go in the document, the rest anywhere. */
export interface ReportParts {
  title: string;
  fontCss: string;
  /** `@page` rules: A4, margins, running title and page numbers where the engine draws margin boxes. */
  pageCss: string;
  css: string;
  /** The report element. */
  html: string;
}

const cssString = (s: string) => {
  const escaped = plain(s).replaceAll("\\", String.raw`\\`).replaceAll('"', String.raw`\"`).replaceAll("\n", " ").replaceAll("<", String.raw`\3C `);
  return `"${escaped}"`;
};

const scopeSelector = (x: string) => `.report ${x.trim()}`;
/** Puts `.report` before every selector of a stylesheet without nested blocks other than `@` rules. */
const scoped = (css: string) => css.replace(/(^|\})([^{}@]+)\{/g, (_, close: string, sel: string) => `${close}${sel.split(",").map(scopeSelector).join(",")}{`);

export function reportParts(story: Story, assets: StoryAssets): ReportParts {
  const { html, toc } = articleBody(story, assets);
  const date = storyDate(story.date);
  const findings = story.sections.filter((s) => s.kind === "finding");
  const ask = story.question && plain(story.question).toLowerCase() !== plain(story.title).toLowerCase() && !story.sections.some((s) => s.kind === "question") ? `<div class="ask"><p class="kicker">La pregunta</p><p class="ask-q">${lineHtml(story.question)}</p></div>` : "";
  const titlePage = `<section class="title-page"><div class="top"><p class="kicker">Informe de análisis</p><p class="when">${esc(date)}</p></div><div class="mid"><h1>${lineHtml(story.title)}</h1>${dekHtml(story.subtitle)}${ask}</div><p class="foot">${[story.author, "Hecho con Trama"].filter(Boolean).map((x) => esc(x!)).join(" · ")}</p></section>`;
  const inBrief = findings.length ? `<h2>En resumen</h2><ol>${headingItems(findings)}</ol>` : "";
  const contents = toc.length >= 4 ? `<nav class="toc"><h2>Contenido</h2><ol>${tocItems(toc)}</ol></nav>` : "";
  const summary = findings.length || toc.length >= 4 ? `<section class="summary">${inBrief}${contents}</section>` : "";
  const pageCss = `@page{size:A4;margin:20mm 20mm 22mm 22mm;@bottom-left{content:${cssString(story.title)};font:400 8pt "${SANS}",sans-serif;color:${DAY["text-3"]};letter-spacing:.04em}@bottom-right{content:counter(page) " / " counter(pages);font:500 8pt "${SANS}",sans-serif;color:${DAY["text-3"]}}}@page:first{@bottom-left{content:none}@bottom-right{content:none}}`;
  return {
    title: story.title,
    fontCss: assets.fontCss,
    pageCss,
    css: scoped(ARTICLE_CSS) + scoped(PROSE) + REPORT_CSS,
    html: `<div class="report"><div class="story">${titlePage}${summary}${html}${colophonHtml(story.title, date)}</div></div>`,
  };
}

/** The report as a standalone HTML file, laid out for A4 when printed. */
export function storyReport(story: Story, assets: StoryAssets): string {
  const p = reportParts(story, assets);
  return `${head(p.title, p.pageCss + p.css + REPORT_SCREEN, p.fontCss)}<body>${p.html}</body></html>`;
}

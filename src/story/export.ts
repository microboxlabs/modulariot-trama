// Story documents of a board: the entry points the export dialog and the agent tools call.
import type { BoardSource } from "../export/render";
import { storyAssets } from "./assets";
import { reportParts, storyPage, storyReport, storySlides, type ReportParts } from "./documents";
import type { Story } from "./story";

export type StoryFormat = "slides" | "page" | "report";

export interface StoryFile {
  html: string;
  /** What could not be drawn, in the person's words. */
  problems: string[];
}

/** `story` as one self-contained HTML file: fonts and figures inline, no network request when opened. */
export async function storyHtml(format: StoryFormat, story: Story, src: BoardSource): Promise<StoryFile> {
  const assets = await storyAssets(story, src);
  const render = format === "slides" ? storySlides : format === "page" ? storyPage : storyReport;
  return { html: render(story, assets), problems: assets.problems };
}

const HOST = "trama-print";

function clearHost() {
  document.getElementById(HOST)?.remove();
  document.getElementById(`${HOST}-style`)?.remove();
}

/**
 * Prints the report through this window's own print dialog, where the person saves it as PDF.
 * The report goes in a hidden element of the app page that print shows alone; it stays until the next print.
 */
export async function printReport(parts: ReportParts): Promise<void> {
  clearHost();
  const style = document.createElement("style");
  style.id = `${HOST}-style`;
  style.textContent = `${parts.fontCss}${parts.pageCss}#${HOST}{display:none}@media print{html,body{margin:0!important;height:auto!important;min-height:0!important;overflow:visible!important;position:static!important;background:#fff!important}body>:not(#${HOST}){display:none!important}#${HOST}{display:block}}`;
  const host = document.createElement("div");
  host.id = HOST;
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<style>${parts.css}</style>${parts.html}`;
  document.head.append(style);
  document.body.append(host);
  await document.fonts.ready;
  const title = document.title;
  document.title = parts.title;
  try {
    await Promise.resolve(window.print());
  } finally {
    document.title = title;
  }
}

/** Prints the report of `story` (see printReport); returns what could not be drawn. */
export async function storyPdf(story: Story, src: BoardSource): Promise<string[]> {
  const assets = await storyAssets(story, src);
  await printReport(reportParts(story, assets));
  return assets.problems;
}

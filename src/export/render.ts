// The board export renderer: a board, or some of its nodes, drawn as readers see it, to SVG and to PNG at any scale.
import { PALETTES, THEME } from "../theme";
import { boardAssets } from "../board/assets";
import { isLive, type BoardDoc, type BoardNode, type LiveNode } from "../board/document";
import { route } from "../board/edges";
import { Feeds, type StateSource } from "../board/feed";
import { bounds } from "../board/geometry";
import { loadAllKinds } from "../board/kinds";
import type { MapSpec } from "../board/kinds/map.info";
import type { Underlay } from "../board/kinds/types";
import { drawLive, levelOf, syncEntry, tileBox, viewPalette, type LiveEntry } from "../board/live";
import { withPalette } from "../board/kinds/color";
import { canvasMeasure, layoutFor, paintNote } from "../board/note/paint";
import { cardFill, noteStyle } from "../board/note/style";
import { arrowHead, edgeInk, FONT_PX, LINE_H, noteLines, PAD_TOP, PAD_X, strokeRoute } from "../board/paint";
import { presented } from "../board/presentation";
import { isMapNode, sourceOf } from "../board/query";
import { legendOf, liveInputs, savedLayerVisible, type LayerVisible } from "../board/viewinputs";
import { styleUrl } from "../board/basemap/styles";
import { captureTiles } from "../board/basemap/capture";
import { drawLegend, legendIcons, legendSelection } from "./legend";
import { exportFamily, exportFont, embeddedFontCss, loadExportFonts } from "./fonts";
import { encodePng } from "./png";
import { isPrepNode, isStepNode, prepInputs, prepName, prepSpecOf } from "../board/prep";
import { drawPrepNode, prepCard, prepLevel } from "../board/prepnode";
import { bandLabel, bandOf, drawStub, LABEL_K, maxRows, stackBands, strokeBand, stubAt, stubOf } from "../board/bands";
import type { NodeState } from "../prep/types";
import type { ReaderLook } from "../prep/miniatures";
import { parseFont, SvgContext, type TextMeasure } from "./svg";

/** Everything a board export reads besides the document; the open board passes its session, other boards their saved state. */
export interface BoardSource {
  doc: BoardDoc;
  /** The rows of each query. */
  live: StateSource | null;
  /** This session's filter and legend conditions; the saved ones when absent. */
  feeds?: Feeds;
  /** This session's map layer choices; the saved ones when absent. */
  layerVisible?: LayerVisible;
  images?: { decoded(board: string, name: string): Promise<HTMLImageElement | null> };
  maps?: { token: string | null; camera?(id: string): { center: [number, number]; zoom: number } | null };
  /** The state of the prep nodes, and the boards that read each table. */
  prep?: { nodeState(board: string, node: string): NodeState | undefined; readers?(table: string): ReaderLook[] };
}

export interface RenderOptions {
  /** Node ids to draw; every node readers see when absent. */
  nodes?: string[];
  /** Space around the nodes, in board units. */
  margin?: number;
  /** Device pixels per board unit map tiles are drawn at. */
  tileScale?: number;
  /** Draw in the day palette whatever the app's theme. */
  day?: boolean;
  /** Leave the space around the cards unpainted. */
  transparent?: boolean;
  /** Board rectangle to draw, with the nodes that touch it; the bounds of the nodes plus `margin` when absent. */
  region?: Box;
  /** Board zoom the picture stands for: each view draws the level it shows at that zoom. Default 1. */
  zoom?: number;
  /** Text of each query and filter node, drawn as a card; without it they are left out, as in view mode. */
  data?: Record<string, string>;
  /** Draw the base map of the maps. Default true. */
  basemap?: boolean;
}

type Box = { x: number; y: number; w: number; h: number };

/** A board drawing independent of any window: `width` × `height` board units. */
export interface BoardPicture {
  width: number;
  height: number;
  /** Ids of the nodes drawn. */
  nodes: string[];
  /** What could not be drawn as on the board, in the person's words. */
  problems: string[];
  /** Draws at `ctx`'s current transform, one unit per board unit; `px` is device pixels per unit. */
  draw(ctx: CanvasRenderingContext2D, px: number): void;
}

const MARGIN = 32;
const SETTLED_S = 60;

const night = () => typeof document !== "undefined" && document.documentElement.dataset.theme === "night";

/** Runs `fn` with the day palette, for drawing code that reads the theme; synchronous so the app never paints in it. */
function asDay<T>(fn: () => T): T {
  const root = document.documentElement;
  if (root.dataset.theme !== "night") return fn();
  const saved = { ...THEME };
  Object.assign(THEME, PALETTES.day);
  root.dataset.theme = "day";
  try {
    return fn();
  } finally {
    root.dataset.theme = "night";
    Object.assign(THEME, saved);
  }
}

function paintCard(ctx: CanvasRenderingContext2D, n: BoardNode, px: number, look: ReturnType<typeof prepCard> | null = null) {
  const fill = look?.fill ?? (n.kind === "note" ? cardFill(noteStyle(n.spec).background, night(), THEME.card) : THEME.card);
  ctx.save();
  if (look?.shadow === false) ctx.shadowColor = "transparent";
  else ctx.shadowColor = `rgba(${THEME.shadowRgb},${Math.min(0.6, 0.06 * Number(THEME.shadowK))})`;
  ctx.shadowBlur = 10 * px;
  ctx.shadowOffsetY = 2 * px;
  ctx.beginPath();
  ctx.roundRect(0, 0, n.w, n.h, 12);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.restore();
  ctx.save();
  ctx.lineWidth = look?.border?.w ?? 1;
  ctx.strokeStyle = look?.border?.color ?? `rgba(${THEME.strokeRgb},0.08)`;
  ctx.setLineDash(look?.border?.dash ?? []);
  ctx.stroke();
  ctx.restore();
}

interface LivePart {
  entry: LiveEntry;
  state: ReturnType<typeof liveInputs>["state"];
  dot: ReturnType<typeof liveInputs>["dot"];
  unbound: boolean;
  underlay?: Underlay;
  legend: ReturnType<typeof legendSelection>;
}

/** Map tiles for map node `n`, or why there are none; null for a schematic map. */
async function tilesOf(n: LiveNode, entry: LiveEntry, src: BoardSource, scale: number, dark: boolean, zoom: number): Promise<Underlay | string | null> {
  const spec = entry.spec as MapSpec | undefined;
  const style = spec ? styleUrl(spec.basemap, dark) : null;
  if (!spec || !style || !entry.reading) return null;
  const token = src.maps?.token;
  if (!token) return "Los mapas sin token de Mapbox salen sin mapa base.";
  const camera = src.maps?.camera?.(n.id) ?? null;
  const fitted = entry.model ? (entry.kind?.camera?.(entry.model) ?? null) : null;
  if (!camera && !fitted) return null;
  const box = tileBox(levelOf(n.w, n.h, zoom), n.w, n.h, zoom);
  try {
    const shot = await captureTiles({ token, style, traffic: spec.traffic, w: box.w, h: box.h, scale, view: camera ?? { bounds: fitted! } });
    return {
      kind: "tiles",
      box,
      image: shot.image,
      project: (ll) => {
        const [x, y] = shot.project(ll);
        return [box.x + x, box.y + y];
      },
    };
  } catch (e) {
    return `El mapa base de un mapa no se pudo dibujar: ${e instanceof Error ? e.message : String(e)}`;
  }
}

/** The nodes of `doc` an export draws, back to front: all of them, or `ids` when given. */
function shownNodes(doc: Pick<BoardDoc, "nodes">, ids?: string[]): BoardNode[] {
  const chosen = ids ? new Set(ids) : null;
  return Object.values(doc.nodes)
    .filter((n) => !chosen || chosen.has(n.id))
    .sort((a, b) => a.z - b.z);
}

const touches = (n: BoardNode, r: Box) => n.x < r.x + r.w && n.x + n.w > r.x && n.y < r.y + r.h && n.y + n.h > r.y;

function paintLabel(ctx: CanvasRenderingContext2D, n: BoardNode, text: string) {
  ctx.beginPath();
  ctx.roundRect(0, 0, n.w, n.h, 12);
  ctx.clip();
  const { lines } = noteLines(ctx, text, n.w, n.h);
  ctx.fillStyle = THEME.noteInk;
  ctx.textBaseline = "top";
  lines.forEach((line, i) => ctx.fillText(line, PAD_X, PAD_TOP + i * LINE_H + (LINE_H - FONT_PX) / 2 - 1));
}

function frameOf(nodes: BoardNode[], margin = MARGIN) {
  const box = bounds(nodes);
  return box && { x: box.x - margin, y: box.y - margin, w: box.w + margin * 2, h: box.h + margin * 2 };
}

/** The size in board units of the picture `renderBoard` makes of `ids`, or null when nothing would be drawn. */
export function pictureSize(doc: BoardDoc, ids?: string[]): { width: number; height: number } | null {
  const f = frameOf(shownNodes(presented(doc), ids));
  return f && { width: f.w, height: f.h };
}

/** Lays out the board or the chosen nodes and prepares rows, images and map tiles; the picture draws without waiting. */
export async function renderBoard(src: BoardSource, opts: RenderOptions = {}): Promise<BoardPicture> {
  await Promise.all([loadExportFonts(), loadAllKinds()]);
  const full = src.doc;
  const shown = opts.data ? full : presented(full);
  const region = opts.region;
  const chosen = shownNodes(shown, opts.nodes);
  const nodes = region ? chosen.filter((n) => touches(n, region)) : chosen;
  const frame = region ?? frameOf(nodes, opts.margin);
  if (!frame) throw new Error(opts.nodes ? "Los nodos elegidos no se muestran en el modo vista." : "La pizarra no tiene nada que mostrar en el modo vista.");
  const zoom = opts.zoom ?? 1;
  const ids = new Set(chosen.map((n) => n.id));
  const edges = Object.values(shown.edges).filter((e) => ids.has(e.from) && ids.has(e.to));

  const feeds = src.feeds ?? new Feeds();
  const visible = src.layerVisible ?? ((m: string, s: string) => savedLayerVisible(full, m, s));
  const t = (typeof performance === "undefined" ? Date.now() : performance.now()) / 1000;
  const problems = new Set<string>();
  const parts = new Map<string, LivePart>();
  const maps: { n: LiveNode; part: LivePart }[] = [];
  for (const n of nodes) {
    if (!isLive(n)) continue;
    const { state, own, fed, dot } = liveInputs(full, n, feeds, src.live, visible);
    const entry = syncEntry(undefined, n, own, t, fed, viewPalette(full, n));
    const part: LivePart = { entry, state, dot, unbound: !sourceOf(full, n.id), legend: [] };
    if (isMapNode(n)) {
      maps.push({ n, part });
      part.legend = legendSelection(full, n, withPalette(viewPalette(full, n), () => legendOf(full, n.id, entry, feeds, src.live)), feeds);
    }
    parts.set(n.id, part);
  }
  const tiles = opts.basemap === false ? [] : await Promise.all(maps.map(({ n, part }) => tilesOf(n, part.entry, src, opts.tileScale ?? 2, !opts.day && night(), zoom)));
  tiles.forEach((underlay, i) => {
    if (typeof underlay === "string") problems.add(underlay);
    else if (underlay) maps[i].part.underlay = underlay;
  });
  const icons = await legendIcons([...parts.values()].flatMap((p) => p.legend));

  const images = new Map<string, HTMLImageElement>();
  const names = boardAssets({ ...full, nodes: Object.fromEntries(nodes.map((n) => [n.id, n])) });
  await Promise.all(
    names.map(async (name) => {
      const img = await src.images?.decoded(full.id, name);
      if (img) images.set(name, img);
      else problems.add("Una imagen de una nota no se pudo leer.");
    }),
  );
  const imageSize = (name: string) => {
    const img = images.get(name);
    return img ? { w: img.naturalWidth || 300, h: img.naturalHeight || 150 } : null;
  };

  const prepState = (id: string) => src.prep?.nodeState(full.id, id);
  const prepMax = maxRows(Object.values(full.nodes).filter(isPrepNode).map((n) => prepState(n.id)));
  const now = Date.now();

  const paintNode = (ctx: CanvasRenderingContext2D, n: BoardNode, px: number, dark: boolean) => {
    if (isPrepNode(n)) {
      const state = prepState(n.id);
      paintCard(ctx, n, px, prepCard(n, state));
      drawPrepNode(ctx, { w: n.w, h: n.h, px: 1 / zoom, k: zoom, t, now, reduced: true, expanded: n.spec.expanded === true, node: n, state, changedAt: -Infinity, inputs: prepInputs(full).get(n.id)?.length ?? 0, readers: n.kind === "table" ? (src.prep?.readers?.(prepName(n)) ?? []) : [] });
      return;
    }
    paintCard(ctx, n, px);
    const part = parts.get(n.id);
    if (part) {
      const level = levelOf(n.w, n.h, zoom);
      drawLive(ctx, part.entry, part.state, {
        w: n.w, h: n.h, px: 1 / zoom, k: zoom, level, t: t + SETTLED_S, dt: 0, reduced: true, hover: null, unbound: part.unbound, edit: false, underlay: level === "tile" ? undefined : part.underlay, dot: part.dot,
      });
      if (part.legend.length && level === "near") drawLegend(ctx, part.legend, tileBox(level, n.w, n.h, zoom), icons);
    } else if (opts.data?.[n.id] !== undefined) {
      paintLabel(ctx, n, opts.data[n.id]);
    } else if (n.kind === "note") {
      const text = typeof n.spec.text === "string" ? n.spec.text : "";
      const layout = layoutFor(text, n.spec, n.w, n.h, canvasMeasure(ctx), imageSize);
      ctx.beginPath();
      ctx.roundRect(0, 0, n.w, n.h, 12);
      ctx.clip();
      paintNote(ctx, layout, { night: dark, far: false, image: (name) => images.get(name) ?? null });
    }
  };

  const paint = (ctx: CanvasRenderingContext2D, px: number) => {
    const dark = night();
    ctx.save();
    if (!opts.transparent) {
      ctx.fillStyle = THEME.canvas;
      ctx.fillRect(0, 0, frame.w, frame.h);
    }
    ctx.translate(-frame.x, -frame.y);
    ctx.lineCap = "round";
    ctx.lineWidth = 1.5;
    const prepEdges = edges.filter((e) => isPrepNode(shown.nodes[e.from]) && isPrepNode(shown.nodes[e.to]));
    const bands = prepEdges.map((e) => {
      const band = bandOf(prepState(e.from), prepMax);
      return { id: e.id, from: e.from, to: e.to, r: route(shown.nodes[e.from], shown.nodes[e.to]), w: band.w, band };
    });
    const stacked = stackBands(bands, (id) => shown.nodes[id]);
    for (const b of bands) {
      const r = stacked.get(b.id)!;
      strokeBand(ctx, r, b.band, b.w, { px: 1 / zoom, night: dark, selected: false, hovered: false });
      if (b.band.rows !== null && zoom >= LABEL_K) bandLabel(ctx, r, b.band.rows, 1 / zoom);
    }
    const level = prepLevel(zoom);
    for (const n of nodes) {
      if (level === "tiny" || !isStepNode(n) || n.spec.expanded === true) continue;
      const stub = stubOf(prepState(n.id), !!prepSpecOf(n)?.key?.length, prepMax);
      if (stub) drawStub(ctx, stubAt(n, stub.w, level === "far"), stub.rows, 1 / zoom, false);
    }
    ctx.lineCap = "round";
    ctx.lineWidth = 1.5;
    for (const e of edges) {
      if (prepEdges.includes(e)) continue;
      const r = route(shown.nodes[e.from], shown.nodes[e.to]);
      ctx.strokeStyle = edgeInk();
      ctx.fillStyle = edgeInk();
      strokeRoute(ctx, r);
      arrowHead(ctx, r, 7);
    }
    for (const n of nodes) {
      ctx.save();
      ctx.translate(n.x, n.y);
      paintNode(ctx, n, px, dark);
      ctx.restore();
    }
    ctx.restore();
  };

  const draw = opts.day ? (ctx: CanvasRenderingContext2D, px: number) => asDay(() => paint(ctx, px)) : paint;
  return { width: frame.w, height: frame.h, nodes: nodes.map((n) => n.id), problems: [...problems], draw };
}

let scratch: CanvasRenderingContext2D | null = null;

/** Measures text in the export faces, like the canvas a PNG is drawn on. */
function exportMeasure(): TextMeasure {
  scratch ??= document.createElement("canvas").getContext("2d")!;
  const ctx = scratch;
  const shifts = new Map<string, number>();
  return {
    measure(font, text) {
      ctx.font = exportFont(font);
      return ctx.measureText(text);
    },
    shift(font, baseline) {
      if (baseline === "alphabetic") return 0;
      const key = `${font}\u0000${baseline}`;
      let s = shifts.get(key);
      if (s === undefined) {
        ctx.font = exportFont(font);
        ctx.textBaseline = "alphabetic";
        const a = ctx.measureText("Hg");
        ctx.textBaseline = baseline;
        const b = ctx.measureText("Hg");
        s = (a.fontBoundingBoxAscent ?? a.actualBoundingBoxAscent) - (b.fontBoundingBoxAscent ?? b.actualBoundingBoxAscent);
        ctx.textBaseline = "alphabetic";
        shifts.set(key, s);
      }
      return s;
    },
  };
}

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error ?? new Error("No se pudo leer una imagen."));
    r.readAsDataURL(blob);
  });
}

/** An image as a data URL: its own bytes when it has a URL, a PNG of its pixels otherwise. */
async function dataUrlOf(source: CanvasImageSource, w: number, h: number): Promise<string> {
  if (source instanceof HTMLImageElement) {
    if (source.src.startsWith("data:")) return source.src;
    return readAsDataUrl(await (await fetch(source.src)).blob());
  }
  if (source instanceof HTMLCanvasElement) return source.toDataURL("image/png");
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  c.getContext("2d")!.drawImage(source, 0, 0);
  return c.toDataURL("image/png");
}

async function drawSvg(p: BoardPicture, idPrefix = "") {
  const ctx = new SvgContext(p.width, p.height, exportMeasure(), exportFamily, idPrefix);
  p.draw(ctx as unknown as CanvasRenderingContext2D, 1);
  const hrefs = new Map<string, string>();
  await Promise.all(ctx.imageList().map(async (i) => hrefs.set(i.id, await dataUrlOf(i.source, i.w, i.h))));
  return { ctx, hrefs };
}

/** The picture as an SVG without its fonts, and the characters each font draws, for pages that hold several pictures. */
export async function pictureSvgPart(p: BoardPicture, idPrefix: string): Promise<{ svg: string; fonts: Map<string, Set<string>> }> {
  const { ctx, hrefs } = await drawSvg(p, idPrefix);
  return { svg: ctx.document(hrefs), fonts: ctx.fonts };
}

/** `@font-face` rules for the export faces that `fonts` (font → characters) uses. */
export const pictureFontCss = (fonts: Map<string, Set<string>>) => embeddedFontCss(fonts, parseFont);

/** The picture as a standalone SVG: text stays text in embedded faces, images are inlined. */
export async function pictureSvg(p: BoardPicture): Promise<string> {
  const { ctx, hrefs } = await drawSvg(p);
  return ctx.document(hrefs, await embeddedFontCss(ctx.fonts, parseFont));
}

/** Sides and area a PNG may have; larger requests get a smaller scale. */
export const PNG_LIMITS = { side: 16384, pixels: 100_000_000 };
const STRIP_PIXELS = 4_194_304;
/** CSS pixels per inch: a 1x export is 96 DPI. */
export const BASE_DPI = 96;

export type Quality = { scale: number } | { dpi: number };

export interface PngResult {
  bytes: Uint8Array;
  width: number;
  height: number;
  scale: number;
  dpi: number;
  /** The scale asked for did not fit the limits. */
  reduced: boolean;
}

/** The scale a PNG of `p` gets for quality `q`, within PNG_LIMITS. */
export function pngScale(p: Pick<BoardPicture, "width" | "height">, q: Quality): { scale: number; reduced: boolean } {
  const want = "dpi" in q ? q.dpi / BASE_DPI : q.scale;
  const fit = Math.min(want, PNG_LIMITS.side / p.width, PNG_LIMITS.side / p.height, Math.sqrt(PNG_LIMITS.pixels / (p.width * p.height)));
  return { scale: fit, reduced: fit < want - 1e-9 };
}

/** A canvas context that draws text in the export faces. */
function withExportFonts(ctx: CanvasRenderingContext2D): CanvasRenderingContext2D {
  return new Proxy(ctx, {
    get(target, key) {
      const v = Reflect.get(target, key, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
    set(target, key, value) {
      return Reflect.set(target, key, key === "font" ? exportFont(String(value)) : value, target);
    },
  });
}

/** Draws `p` on a canvas at `scale` device pixels per board unit, its top left at (`dx`, `dy`) device pixels, with text in the export faces. */
export function paintPicture(ctx: CanvasRenderingContext2D, p: BoardPicture, scale: number, dx = 0, dy = 0) {
  ctx.setTransform(scale, 0, 0, scale, dx, dy);
  p.draw(withExportFonts(ctx), scale);
}

/** The picture as a PNG at quality `q`, drawn in strips so a large board does not exceed what one canvas holds. */
export async function picturePng(p: BoardPicture, q: Quality): Promise<PngResult> {
  const { scale, reduced } = pngScale(p, q);
  const width = Math.max(1, Math.round(p.width * scale));
  const height = Math.max(1, Math.round(p.height * scale));
  const dpi = BASE_DPI * scale;
  const rows = Math.max(1, Math.floor(STRIP_PIXELS / width));
  async function* strips() {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    for (let y = 0; y < height; y += rows) {
      const h = Math.min(rows, height - y);
      if (canvas.height !== h) canvas.height = h;
      const raw = canvas.getContext("2d");
      if (!raw) throw new Error("No se pudo crear la imagen.");
      paintPicture(raw, p, scale, 0, -y);
      const data = raw.getImageData(0, 0, width, h).data;
      yield new Promise<Uint8ClampedArray>((r) => setTimeout(() => r(data), 0));
    }
  }
  const bytes = await encodePng(width, height, dpi, strips());
  return { bytes, width, height, scale, dpi, reduced };
}

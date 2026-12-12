// Image exports of a board, some of its nodes, or a board that is not open, ready to save.
import { isLive, isQueryNode, type BoardDoc, type BoardQuery } from "../board/document";
import type { StateSource } from "../board/feed";
import { kindOf, parseSpec } from "../board/kinds";
import type { QueryState } from "../live/client";
import { bounds } from "../board/geometry";
import { BASE_DPI, paintPicture, pictureSvg, picturePng, renderBoard, type BoardSource, type Quality } from "./render";

export type ImageFormat = "png" | "svg";

export interface BoardImage {
  bytes: Uint8Array;
  /** Pixels for a PNG; board units, the SVG's own size, for an SVG. */
  width: number;
  height: number;
  /** The PNG did not fit its limits at the quality asked for and came out smaller. */
  reduced: boolean;
  problems: string[];
}

const SVG_TILE_SCALE = 2;

function tileScaleOf(format: ImageFormat, quality: Quality): number {
  if (format === "svg") return SVG_TILE_SCALE;
  return "dpi" in quality ? quality.dpi / BASE_DPI : quality.scale;
}

export async function boardImage(src: BoardSource, format: ImageFormat, quality: Quality, nodes?: string[]): Promise<BoardImage> {
  const tileScale = tileScaleOf(format, quality);
  const picture = await renderBoard(src, { nodes, tileScale });
  if (format === "svg") {
    const svg = await pictureSvg(picture);
    return { bytes: new TextEncoder().encode(svg), width: picture.width, height: picture.height, reduced: false, problems: picture.problems };
  }
  const png = await picturePng(picture, quality);
  return { bytes: png.bytes, width: png.width, height: png.height, reduced: png.reduced, problems: picture.problems };
}

export interface Snapshot {
  /** PNG in base64. */
  image: string;
  width: number;
  height: number;
  region: { x: number; y: number; w: number; h: number };
  scale: number;
  problems: string[];
}

const SNAPSHOT_PAD = 40;

/** The board rectangle a snapshot shows and its pixels per board unit: `region`, or every node with some space around. */
export function snapshotArea(doc: BoardDoc, region?: Snapshot["region"], maxSize = 1400): { area: Snapshot["region"]; scale: number } {
  const fit = bounds(Object.values(doc.nodes));
  const all = fit ? { x: fit.x - SNAPSHOT_PAD, y: fit.y - SNAPSHOT_PAD, w: fit.w + SNAPSHOT_PAD * 2, h: fit.h + SNAPSHOT_PAD * 2 } : { x: -400, y: -300, w: 800, h: 600 };
  const area = region ?? all;
  return { area, scale: Math.min(2, maxSize / Math.max(area.w, area.h)) };
}

/** A PNG of a board rectangle as the board shows it at that zoom, without base maps; query and filter nodes are cards with their `data` text. */
export async function boardSnapshot(src: BoardSource, data: Record<string, string>, region?: Snapshot["region"], maxSize?: number): Promise<Snapshot> {
  const { area, scale } = snapshotArea(src.doc, region, maxSize);
  const picture = await renderBoard(src, { region: area, zoom: scale, data, basemap: false });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(area.w * scale));
  canvas.height = Math.max(1, Math.round(area.h * scale));
  paintPicture(canvas.getContext("2d")!, picture, scale);
  const image = canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
  return { image, width: canvas.width, height: canvas.height, region: area, scale: Math.round(scale * 1000) / 1000, problems: picture.problems };
}

/** The rows this computer last read for every query of `doc`, for a board that is not open; `unread` counts queries with none. */
export async function lastRows(doc: BoardDoc, read: (q: BoardQuery) => Promise<QueryState | null>): Promise<{ rows: StateSource; unread: number }> {
  const states = new Map<string, QueryState>();
  const ids = new Set(Object.values(doc.nodes).flatMap((n) => (isQueryNode(n) && doc.queries[n.queryId] ? [n.queryId] : [])));
  await Promise.all(
    [...ids].map(async (id) => {
      const s = await read(doc.queries[id]).catch(() => null);
      if (s?.reading) states.set(id, s);
    }),
  );
  return { rows: { state: (id) => (id ? states.get(id) : undefined) }, unread: ids.size - states.size };
}

/** The states of the window showing a board, with `rows` for each query the window holds no rows of: a window in the background reads none. */
export function withLastRows(session: StateSource | null, rows: StateSource): StateSource {
  return {
    state: (id) => {
      const s = session?.state(id);
      return s?.reading ? s : (rows.state(id) ?? s);
    },
  };
}

/** A short name for node `id`: a view's title or a note's first line. */
export function nodeLabel(doc: BoardDoc, id: string): string {
  const n = doc.nodes[id];
  if (!n) return "Nodo";
  if (isLive(n)) {
    const info = kindOf(n.view.kind);
    const parsed = parseSpec(n.view.kind, n.view.spec);
    return (info && "spec" in parsed ? info.title(parsed.spec) : info?.label) || "Vista";
  }
  const text = typeof n.spec.text === "string" ? n.spec.text : "";
  const line = text.split("\n").map((l) => l.replace(/^[#>\-*\s]+/, "").replace(/^\[[ xX]\]\s*/, "").replace(/[*_`~]/g, "").trim()).find(Boolean);
  return line ? line.slice(0, 60) : "Nota";
}

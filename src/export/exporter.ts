// Image exports of a board, some of its nodes, or a board that is not open, ready to save.
import { isLive, isQueryNode, type BoardDoc, type BoardQuery } from "../board/document";
import type { StateSource } from "../board/feed";
import { kindOf, parseSpec } from "../board/kinds";
import type { QueryState } from "../live/client";
import { BASE_DPI, pictureSvg, picturePng, renderBoard, type BoardSource, type Quality } from "./render";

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

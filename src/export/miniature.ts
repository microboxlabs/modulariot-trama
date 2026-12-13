// A board drawn small, as a viewer sees it, for the miniatures of the boards that read a table.
import type { BoardDoc } from "../board/document";
import type { StateSource } from "../board/feed";
import { THEME } from "../theme";
import { paintPicture, renderBoard, type BoardPicture, type BoardSource } from "./render";
import type { Size } from "../prep/miniatures";

/** Views draw at the detail of this zoom, so a chart reads as a chart and not as blocks. */
const DETAIL_ZOOM = 0.5;
/** Pixels per CSS pixel above the screen's, so a card miniature stays sharp when the board is zoomed in. */
const OVERSAMPLE = 2;

/** One canvas per size with `doc` fitted and centred on the canvas colour; an empty one when the board shows nothing. */
export async function drawMiniatures(doc: BoardDoc, rows: StateSource, sizes: readonly Size[], images: BoardSource["images"]): Promise<HTMLCanvasElement[]> {
  let picture: BoardPicture | null = null;
  try {
    picture = await renderBoard({ doc, live: rows, images }, { basemap: false, zoom: DETAIL_ZOOM });
  } catch {
    picture = null;
  }
  const dpr = (typeof window === "undefined" ? 1 : window.devicePixelRatio || 1) * OVERSAMPLE;
  return sizes.map(({ w, h }) => {
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext("2d");
    if (!ctx) return canvas;
    ctx.fillStyle = THEME.canvas;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (picture) {
      const s = Math.min(w / picture.width, h / picture.height) * dpr;
      paintPicture(ctx, picture, s, (canvas.width - picture.width * s) / 2, (canvas.height - picture.height * s) / 2);
    }
    return canvas;
  });
}

// A picture of the whole board for share cards: the export drawing, fitted in a fixed frame.
import { THEME } from "../theme";
import { paintPicture, renderBoard, type BoardSource } from "../export/render";
import type { PublishRequest } from "./contract";

export const THUMB = { w: 800, h: 500 };
const PAD = 48;
const MAX_BYTES = 1_000_000;

/** Scale that fits a `w` × `h` picture in THUMB with a margin, never enlarging past 1. */
export const thumbScale = (w: number, h: number) => Math.min(1, (THUMB.w - PAD * 2) / Math.max(w, 1), (THUMB.h - PAD * 2) / Math.max(h, 1));

function toBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

async function encode(canvas: HTMLCanvasElement): Promise<Blob | null> {
  for (const [type, q] of [["image/webp", 0.85], ["image/jpeg", 0.85], ["image/jpeg", 0.6]] as const) {
    const blob = await toBlob(canvas, type, q);
    if (blob?.type === type && blob.size <= MAX_BYTES) return blob;
  }
  return null;
}

/** Draws the board as readers see it, in the current theme, at `pixels` device pixels per point; an empty frame when nothing is shown. */
export async function drawBoard(src: BoardSource, canvas: HTMLCanvasElement, pixels = 1) {
  const picture = await renderBoard(src, { margin: 0 }).catch(() => null);
  canvas.width = THUMB.w * pixels;
  canvas.height = THUMB.h * pixels;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = THEME.canvas;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (!picture) return;
  const s = thumbScale(picture.width, picture.height);
  paintPicture(ctx, picture, s * pixels, ((THUMB.w - picture.width * s) / 2) * pixels, ((THUMB.h - picture.height * s) / 2) * pixels);
}

export async function renderThumbnail(src: BoardSource): Promise<NonNullable<PublishRequest["thumbnail"]> | null> {
  const canvas = document.createElement("canvas");
  await drawBoard({ ...src, maps: undefined }, canvas);
  const blob = await encode(canvas);
  if (!blob) return null;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCodePoint(...bytes.subarray(i, i + 0x8000));
  return { contentType: blob.type as "image/webp" | "image/jpeg", data: btoa(text) };
}

// The ModularIoT platform's vehicle pin: a drop with a face (viewBox 30 × 50, anchored at its round
// centre) whose colour follows the speed-limit condition, a symptom badge at its tip, and grey states.
import { font } from "../draw";
import { notifyKindsChanged } from "../index";

export type Face = "happy" | "serious" | "angry" | "disconnected";

export const PIN_COLORS = { happy: "#3B82F6", serious: "#F59E0B", angry: "#DC2626", grey: "#6B7280" } as const;

const FACE_OF: Record<number, Exclude<Face, "disconnected">> = { 1: "happy", 2: "serious", 3: "serious", 4: "angry" };

export interface PinLook {
  color: string;
  /** The outline keeps the speed colour on a grey pin. */
  line: string;
  face: Face;
  grey: boolean;
}

/** Speed-limit condition 1 blue, 2–3 amber, 4 red, anything else blue; lost signal grey and disconnected, engine off grey. */
export function pinLook(speed: number | null, lost: boolean, off: boolean): PinLook {
  const face = FACE_OF[speed ?? 0] ?? "happy";
  const line = PIN_COLORS[face];
  if (lost) return { color: PIN_COLORS.grey, line, face: "disconnected", grey: true };
  if (off) return { color: PIN_COLORS.grey, line, face, grey: true };
  return { color: line, line, face, grey: false };
}

export type Badge = "observation" | "compromissed" | "critical_condition" | "code_black";

const BADGE_OF: Record<number, Badge> = { 1: "observation", 2: "compromissed", 3: "critical_condition", 4: "code_black" };

/** Symptom condition 1–4 to its atlas icon; 0 and others have none. */
export const badgeOf = (condition: number | null): Badge | null => BADGE_OF[condition ?? 0] ?? null;

/** Cells of the atlas (500 × 500 each, left to right). */
const CELL: Record<Badge, number> = { observation: 1, compromissed: 2, critical_condition: 5, code_black: 6 };

export interface PinUnit {
  speed: number | null;
  condition: number | null;
}

/** A cluster takes its units' highest speed-limit and symptom conditions and is never grey. */
export function clusterLook(units: readonly PinUnit[]): { look: PinLook; badge: Badge | null; speed: number; condition: number } {
  const speed = Math.max(0, ...units.map((u) => u.speed ?? 0));
  const condition = Math.max(0, ...units.map((u) => u.condition ?? 0));
  return { look: pinLook(speed, false, false), badge: badgeOf(condition), speed, condition };
}

/** Height of a cluster's drop for `n` units, from a single pin's height: it grows up to 70 units. */
export const clusterHeight = (single: number, n: number) => single * 1.4 * (1 + Math.min(70, n) / 70);

const METERS_PER_DEGREE = 111_320;
const STEP_METERS = 10;

/**
 * Screen angle (radians, clockwise from up) of a compass heading at `lonLat`: projects a point a few
 * metres ahead, so a rotated or tilted map turns the pin with it. Without a projection, the heading.
 */
export function pinAngle(project: (ll: [number, number]) => [number, number] | null, lonLat: [number, number], heading: number): number {
  const rad = (heading * Math.PI) / 180;
  const [lon, lat] = lonLat;
  const dLat = (Math.cos(rad) * STEP_METERS) / METERS_PER_DEGREE;
  const dLon = (Math.sin(rad) * STEP_METERS) / (METERS_PER_DEGREE * Math.cos((lat * Math.PI) / 180));
  const a = project(lonLat);
  const b = project([lon + dLon, lat + dLat]);
  if (!a || !b) return rad;
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  if (!Number.isFinite(vx) || !Number.isFinite(vy) || (vx === 0 && vy === 0)) return rad;
  return Math.atan2(vx, -vy);
}

/** The point `d` ahead of an anchor along screen angle `a`. */
export const tipOffset = (a: number, d: number): [number, number] => [Math.sin(a) * d, -Math.cos(a) * d];

/** Whether `p` falls on a drop of height `h` anchored at `x`, `y` and turned by `a`. */
export function onDrop(p: { x: number; y: number }, x: number, y: number, a: number, h: number): boolean {
  const dx = p.x - x;
  const dy = p.y - y;
  const k = 50 / h;
  const lx = (dx * Math.cos(a) + dy * Math.sin(a)) * k;
  const ly = (-dx * Math.sin(a) + dy * Math.cos(a)) * k;
  if (lx * lx + ly * ly <= 15.5 * 15.5) return true;
  const up = -ly;
  return up > 0 && up <= 28.6 && Math.abs(lx) <= (15 * (28.6 - up)) / 28.6 + 1;
}

const BACKGROUND = "M12.5659 3.82117C13.7014 1.99485 16.2986 1.99485 17.4341 3.82117C21.6666 10.6285 29.935 24.7203 29.935 30.918C29.935 39.2476 23.2484 46 15 46C6.75161 46 0.0649697 39.2476 0.0649693 30.918C0.0649691 24.7203 8.33343 10.6285 12.5659 3.82117Z";
const INNER = "M12.5504 11.5877C13.6671 9.7146 16.3079 9.71461 17.4245 11.5877C20.6413 16.9833 25.9015 26.4695 25.9015 30.8041C25.9015 37.0478 21.0151 42.1094 14.9875 42.1094C8.95984 42.1094 4.07347 37.0478 4.07347 30.8041C4.07347 26.4695 9.3337 16.9833 12.5504 11.5877Z";
const OUTER = "M17.0183 5.50805C19.0142 8.80935 21.8789 13.7421 24.243 18.5737C25.4252 20.9898 26.4782 23.3723 27.2345 25.5078C27.9948 27.6542 28.4394 29.5076 28.4394 30.8804C28.4394 38.588 22.4064 44.8066 15.0001 44.8066C7.59374 44.8066 1.56069 38.588 1.56069 30.8804C1.56069 29.5076 2.00528 27.6542 2.76557 25.5078C3.52195 23.3723 4.5749 20.9898 5.75709 18.5737C8.12119 13.7421 10.9859 8.80935 12.9818 5.50805C13.915 3.9646 16.0851 3.9646 17.0183 5.50805Z";

type Ellipse = [number, number, number, number];
interface FaceShape {
  fill: string[];
  ellipses: Ellipse[];
  stroke: string[];
}

const EYES: Ellipse[] = [[11.1496, 28.3969, 2.31026, 2.25], [18.8505, 28.3969, 2.31026, 2.25]];

const FACES: Record<Face, FaceShape> = {
  happy: { fill: [], ellipses: EYES, stroke: ["M11.9197 32.8969C11.9197 32.8969 11.9486 35.8969 15.0145 35.8969C18.0804 35.8969 18.0804 32.8969 18.0804 32.8969"] },
  serious: { fill: [], ellipses: EYES, stroke: ["M12.4999 34.0219L17.9999 32.0219"] },
  angry: {
    fill: [
      "M17.2425 29.5582C17.4057 29.8045 17.6158 30.0163 17.8608 30.1814C18.1059 30.3465 18.381 30.4618 18.6706 30.5206C18.9601 30.5794 19.2585 30.5806 19.5485 30.5241C19.8385 30.4676 20.1146 30.3545 20.3609 30.1913C20.6072 30.0282 20.819 29.8181 20.9841 29.573C21.1492 29.328 21.2645 29.0529 21.3233 28.7633C21.3821 28.4737 21.3833 28.1754 21.3268 27.8854C21.2703 27.5954 21.1572 27.3193 20.994 27.073L19.1183 28.3156L17.2425 29.5582Z",
      "M10.1997 27.0074C10.0281 27.248 9.9056 27.52 9.83916 27.8079C9.77271 28.0958 9.76362 28.394 9.81241 28.6854C9.8612 28.9768 9.96691 29.2557 10.1235 29.5063C10.2801 29.7569 10.4845 29.9741 10.7251 30.1457C10.9656 30.3173 11.2376 30.4398 11.5256 30.5062C11.8135 30.5727 12.1116 30.5818 12.4031 30.533C12.6945 30.4842 12.9734 30.3785 13.224 30.2219C13.4746 30.0653 13.6918 29.8609 13.8634 29.6203L12.0315 28.3138L10.1997 27.0074Z",
    ],
    ellipses: [],
    stroke: ["M12.8932 35.1318C12.8932 35.1318 12.9214 32.1318 15.9073 32.1318C18.8932 32.1318 18.8932 35.1318 18.8932 35.1318"],
  },
  disconnected: {
    fill: [],
    ellipses: [[15, 34.4185, 1.47385, 1.92163]],
    stroke: ["M8.6131 29.8068L8.8476 30.0487C10.0134 31.2516 11.9386 31.2667 13.1231 30.0821L13.3985 29.8068", "M16.6015 29.8068L16.8359 30.0487C18.0018 31.2516 19.9269 31.2667 21.1115 30.0821L21.3869 29.8068"],
  },
};

interface Paths {
  background: Path2D;
  inner: Path2D;
  outer: Path2D;
  faces: Record<Face, { fill: Path2D; stroke: Path2D }>;
}

let paths: Paths | null = null;

function pathsOf(): Paths {
  if (paths) return paths;
  const face = (f: FaceShape) => {
    const fill = new Path2D();
    for (const d of f.fill) fill.addPath(new Path2D(d));
    for (const [cx, cy, rx, ry] of f.ellipses) {
      fill.moveTo(cx + rx, cy);
      fill.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    }
    const stroke = new Path2D();
    for (const d of f.stroke) stroke.addPath(new Path2D(d));
    return { fill, stroke };
  };
  paths = {
    background: new Path2D(BACKGROUND),
    inner: new Path2D(INNER),
    outer: new Path2D(OUTER),
    faces: { happy: face(FACES.happy), serious: face(FACES.serious), angry: face(FACES.angry), disconnected: face(FACES.disconnected) },
  };
  return paths;
}

const drawable = () => typeof Path2D !== "undefined";

/** The drop of height `h` anchored at `x`, `y`, turned by `a` radians. */
export function drawDrop(ctx: CanvasRenderingContext2D, look: PinLook, x: number, y: number, a: number, h: number) {
  if (!drawable()) return;
  const p = pathsOf();
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(a);
  ctx.scale(h / 50, h / 50);
  ctx.translate(-15, -31);
  ctx.fillStyle = "#ffffff";
  ctx.fill(p.background);
  ctx.fillStyle = look.color;
  ctx.fill(p.inner);
  ctx.strokeStyle = look.line;
  ctx.lineWidth = 1;
  ctx.stroke(p.outer);
  const face = p.faces[look.face];
  ctx.fillStyle = "#ffffff";
  ctx.fill(face.fill);
  ctx.strokeStyle = "#ffffff";
  ctx.lineCap = "round";
  ctx.stroke(face.stroke);
  ctx.restore();
}

let atlas: HTMLImageElement | null = null;
let atlasLoad: Promise<void> | null = null;
const cells = new Map<Badge, HTMLCanvasElement>();
const CELL_PX = 96;

function loadAtlas() {
  if (typeof Image === "undefined" || typeof document === "undefined") return;
  atlasLoad ??= import("./atlas").then(
    (m) =>
      new Promise<void>((resolve) => {
        const img = new Image();
        img.onload = () => {
          atlas = img;
          notifyKindsChanged();
          resolve();
        };
        img.onerror = () => resolve();
        img.src = m.default;
      }),
    (e: unknown) => console.warn("pin atlas:", e),
  );
}

/** A badge cell scaled down once, so small badges stay smooth. */
function cellOf(b: Badge): HTMLCanvasElement | null {
  if (!atlas) {
    loadAtlas();
    return null;
  }
  let c = cells.get(b);
  if (!c) {
    c = document.createElement("canvas");
    c.width = c.height = CELL_PX;
    const g = c.getContext("2d");
    if (!g) return null;
    g.imageSmoothingQuality = "high";
    g.drawImage(atlas, CELL[b] * 500, 0, 500, 500, 0, 0, CELL_PX, CELL_PX);
    cells.set(b, c);
  }
  return c;
}

/** The symptom badge of a pin of height `h`: `size` tall, its bottom centre `h / 2` ahead of the anchor. */
export function drawBadge(ctx: CanvasRenderingContext2D, b: Badge, x: number, y: number, a: number, h: number, scale = 1) {
  const img = cellOf(b);
  if (!img) return;
  const size = h * 0.7 * scale;
  const [ox, oy] = tipOffset(a, h * 0.5);
  ctx.save();
  ctx.translate(x + ox, y + oy);
  ctx.rotate(a);
  ctx.drawImage(img, -size / 2, -size, size, size);
  ctx.restore();
}

/** The cluster count: a yellow pill below and left of the anchor, sized like the platform's for `single`-tall pins. */
export function drawCount(ctx: CanvasRenderingContext2D, n: number, x: number, y: number, single: number) {
  const k = (single / 50) * (1 + Math.min(100, n) / 100);
  const size = 12 * k;
  const text = String(n);
  ctx.font = font(size, 600);
  const w = ctx.measureText(text).width + 16 * k;
  const h = size + 12 * k;
  const cx = x - 20 * k;
  const cy = y + 18 * k;
  ctx.beginPath();
  ctx.roundRect(cx - w / 2, cy - h / 2, w, h, h / 2);
  ctx.fillStyle = "#FDE047";
  ctx.fill();
  ctx.lineWidth = 3 * (single / 50);
  ctx.strokeStyle = "#ffffff";
  ctx.stroke();
  ctx.fillStyle = "#000000";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, cx, cy + 0.5 * k);
  ctx.textAlign = "left";
}

/** "Sin señal · hace 12 min" beside a grey pin, white on dark grey. */
export function drawPinLabel(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, px: number) {
  const size = 11 * px;
  ctx.font = font(size, 500);
  const w = ctx.measureText(text).width + 12 * px;
  const h = size + 7 * px;
  ctx.beginPath();
  ctx.roundRect(x, y - h / 2, w, h, 4 * px);
  ctx.fillStyle = "rgba(55, 65, 81, 0.92)";
  ctx.fill();
  ctx.lineWidth = px;
  ctx.strokeStyle = "#ffffff";
  ctx.stroke();
  ctx.fillStyle = "#ffffff";
  ctx.textBaseline = "middle";
  ctx.fillText(text, x + 6 * px, y + 0.5 * px);
}

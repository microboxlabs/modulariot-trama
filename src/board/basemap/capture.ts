// Map tiles for an export: a hidden Mapbox map drawn once at the export's pixel ratio, copied to a canvas and removed.
import { addTraffic } from "./layer";

type Camera = [number, number, number, number];

export interface TileShot {
  image: HTMLCanvasElement;
  /** Longitude and latitude to a point in the `w` × `h` box the tiles fill. */
  project(lonLat: [number, number]): [number, number];
}

export interface TileRequest {
  token: string;
  style: string;
  traffic: boolean;
  w: number;
  h: number;
  /** Device pixels per box unit. */
  scale: number;
  view: { center: [number, number]; zoom: number } | { bounds: Camera };
}

const MAX_SIDE = 4096;
const WAIT_MS = 20_000;
const TILE = 512;

const mercX = (lon: number) => (lon + 180) / 360;
const mercY = (lat: number) => {
  const s = Math.sin((Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI) / 180);
  return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
};

/** Web Mercator, the projection the board's maps use, for a north-up map at `center` and `zoom`. */
export function mercator(center: [number, number], zoom: number, w: number, h: number): TileShot["project"] {
  const world = TILE * 2 ** zoom;
  const cx = mercX(center[0]);
  const cy = mercY(center[1]);
  return ([lon, lat]) => [(mercX(lon) - cx) * world + w / 2, (mercY(lat) - cy) * world + h / 2];
}

/** Mapbox reads the pixel ratio from the window, so it is set for as long as the hidden map draws. */
async function withPixelRatio<T>(ratio: number, run: () => Promise<T>): Promise<T> {
  const own = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
  Object.defineProperty(window, "devicePixelRatio", { configurable: true, get: () => ratio });
  try {
    return await run();
  } finally {
    if (own) Object.defineProperty(window, "devicePixelRatio", own);
    else delete (window as { devicePixelRatio?: number }).devicePixelRatio;
  }
}

/** Draws the tiles of `r` and returns them with the projection marks need; rejects when the map does not finish. */
export async function captureTiles(r: TileRequest): Promise<TileShot> {
  const gl = (await import("./gl")).default;
  const ratio = Math.max(1, Math.min(r.scale, MAX_SIDE / Math.max(r.w, r.h, 1)));
  const host = document.createElement("div");
  host.style.cssText = `position:fixed;left:-100000px;top:0;width:${r.w}px;height:${r.h}px;pointer-events:none;`;
  document.body.append(host);
  try {
    return await withPixelRatio(ratio, async () => {
      const start = "bounds" in r.view ? { bounds: [[r.view.bounds[0], r.view.bounds[1]], [r.view.bounds[2], r.view.bounds[3]]] as [[number, number], [number, number]], fitBoundsOptions: { padding: Math.max(0, Math.min(16, r.w / 5, r.h / 5)), maxZoom: 16 } } : { center: r.view.center, zoom: r.view.zoom };
      const map = new gl.Map({
        container: host,
        style: r.style,
        accessToken: r.token,
        projection: "mercator",
        attributionControl: false,
        interactive: false,
        trackResize: false,
        performanceMetricsCollection: false,
        preserveDrawingBuffer: true,
        fadeDuration: 0,
        maxPitch: 0,
        ...start,
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = window.setTimeout(() => reject(new Error("El mapa base no terminó de cargar.")), WAIT_MS);
          map.on("error", (e) => {
            if ((e as { error?: { status?: number } }).error?.status === 401) {
              clearTimeout(timer);
              reject(new Error("Mapbox rechazó el token."));
            }
          });
          map.once("style.load", () => {
            if (r.traffic) addTraffic(map);
          });
          map.once("idle", () => {
            clearTimeout(timer);
            resolve();
          });
        });
        const source = map.getCanvas();
        const image = document.createElement("canvas");
        image.width = source.width;
        image.height = source.height;
        image.getContext("2d")!.drawImage(source, 0, 0);
        const c = map.getCenter();
        return { image, project: mercator([c.lng, c.lat], map.getZoom(), r.w, r.h) };
      } finally {
        map.remove();
      }
    });
  } finally {
    host.remove();
  }
}

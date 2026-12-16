import { THEME, THEME_EVENT } from "../theme";
import { can, keyAction, type BoardAction, type BoardMode } from "./access";
import { copySelection, instantiate, type Clip } from "./clipboard";
import { shownStatus, type LiveClient, type QueryState } from "../live/client";
import { dropUnusedQueries, isLive, isQueryNode, newId, noteNode, OPEN, topZ, VIEW_GAP, type BoardDoc, type BoardEdge, type BoardNode, type BoardQuery, type LiveNode, type LiveView, type QueryNode, type Rect } from "./document";
import { drawLive, frameOf, layoutScale, levelOf, syncEntry, tileBox, viewPalette, type LiveEntry } from "./live";
import { paletteOf, withPalette } from "./kinds/color";
import { missingOf, type DataLayer, type LayerFeed } from "./kinds/geo/layer";
import { kindOf, loadAllKinds, onKindLoaded, parseSpec } from "./kinds";
import { defaultLayer } from "./kinds/map.info";
import { fitView } from "./kinds/fit";
import type { DetailCard, NodeAction, SearchHit } from "./kinds/types";
import { adoptLayer, edgeFlow, inputOf, isExpanded, isFoldable, isMapNode, keepOneSource, nextViewSpot, outputsOf, queryIdsOf, queryNode, renameLayerSource, setExpanded, sourceOf, viewNode } from "./query";
import { Feeds } from "./feed";
import { EMPTY_FILTER, FILTER_SIZE, isFilterNode, type Condition, type FilterSpec } from "./filter";
import { drawFilterNode } from "./filternode";
import { isDataNode, isShownEdge } from "./presentation";
import { layerFeedsOf, legendOf, liveInputs, localConditions, savedLayerVisible, savedLegend } from "./viewinputs";
import { connectionLogo, drawQueryNode, onLogoLoad, READABLE_K } from "./querynode";
import { defaultPrepSpec, isPrepNode, isStepNode, prepInputs, prepName, prepNode, prepSpecOf, type PrepKind, type PrepNode, type PrepSpec } from "./prep";
import { drawPrepNode, prepCard, prepHit, prepLevel, takesFile, type PrepLook } from "./prepnode";
import { bandLabel, bandOf, drawStub, EasedWidths, hitStub, LABEL_K, maxRows, stackBands, strokeBand, stubAt, stubOf, type Band, type BandEnd, type Stub } from "./bands";
import type { PrepClient } from "../prep/client";
import { CARD, type Miniatures } from "../prep/miniatures";
import { bounds, intersects } from "./geometry";
import { distanceToRoute, edgeBlocked, route, routeToPoint, type Route } from "./edges";
import { RestGuard } from "./rest";
import { drawDots, drawRunDots, FlowClock, flowMode, highlight, IdleFlow, moreUrgent, phaseOf, PULSE_S, pulseDot, type FlowMode, type FlowNeed } from "./flow";
import { legendTarget, withSelection, writes, type LegendRow, type LegendTarget } from "./legend";
import {
  CORNERS,
  SIDES,
  cornerPoint,
  hitCorner,
  hitSide,
  marquee,
  rectFrom,
  resizeRect,
  sidePoint,
  NORMAL,
  topHit,
  type Corner,
  type Point,
  type Side,
} from "./geometry";
import {
  DRAG_SPRING,
  SETTLE_SPRING,
  approach,
  clamp,
  decay,
  easeOutBack,
  easeOutCubic,
  flightView,
  planFlight,
  springAtRest,
  stepSpring,
  type Flight,
  type Spring1,
} from "./motion";
import { edgeInk, edgeInkHover, arrowHead, strokeRoute } from "./paint";
import type { Assets } from "./assets";
import type { Layout } from "./note/layout";
import { toggleTask } from "./note/markdown";
import { canvasMeasure, layoutFor, paintNote } from "./note/paint";
import { cardFill, cssVars, METRICS, noteStyle } from "./note/style";
import type { BoardStore } from "./store";
import { AgentLayer, strokePartial } from "./agentlayer";
import { planPlayback, type Playback, type PlayStep } from "../agent/playback";
import type { PresenceHub } from "../agent/presence";
import type { BasemapLayer } from "./basemap/layer";
import type { Template } from "../platform/template";
import type { BoardSource } from "../export/render";


export interface PerfStats {
  renders: number;
  /** Frames drawn since the view started. */
  frames: number;
  /** What asked the last frame for another one; empty at rest. */
  busy: string[];
  p50: number;
  p95: number;
  visible: number;
  total: number;
  zoom: number;
  dpr: number;
}

const MIN_K = 0.05;
const MAX_K = 4;
const ENTER_S = 0.55;
const EXIT_S = 0.28;
const OPEN_STAGGER_S = 0.014;
const OPEN_STAGGER_MAX_S = 0.35;
const ENTER_RISE = 18;
const DRAG_THRESHOLD = 3;
const CORNER_TOL = 7;
const PORT_OFFSET = 14;
const PORT_TOL = 8;
const EDGE_TOL = 6;
const NUDGE = 1;
const NUDGE_BIG = 10;
const PASTE_STEP = 24;

const FOLLOW_QUIET_S = 2.5;
const FOLLOW_PAD = 120;
const TRAIL_FRAME_MS = 120;
const FOLLOW_EDGE = 60;
const FOLLOW_SMALL_PX = 90;
const DROP_FROM = 80;
const DROP_S = 0.9;
const SPLASH_S = 0.55;
const SPLASH_BLOTS = 7;
const FLOW_MIN_K = 0.15;
const DASH = [4, 4];
const NO_DASH: number[] = [];
/** Thumbnails draw at least at this zoom's detail, so a small one shows the far view and not blocks. */
const THUMB_MIN_K = 0.36;

interface Feed {
  queryId: string;
  /** The edge points from the view to the query node, so dots travel against it. */
  reversed: boolean;
  phase: number;
}

/** A band as drawn this frame: its route after stacking, its eased width, and the node it runs into. */
interface BandGeo {
  r: Route;
  band: Band;
  w: number;
  to: string;
  moving: boolean;
}

interface CachedRoute {
  ax: number;
  ay: number;
  aw: number;
  ah: number;
  bx: number;
  by: number;
  bw: number;
  bh: number;
  r: Route;
}

let clipboard: Clip | null = null;
let pasteCount = 0;

type Gesture =
  | { kind: "none" }
  | { kind: "pan"; x: number; y: number; t: number }
  | {
      kind: "move";
      ids: string[];
      start: Map<string, Point>;
      origin: Point;
      dx: number;
      dy: number;
      moved: boolean;
      clickId: string | null;
    }
  | { kind: "resize"; id: string; corner: Corner; start: Rect; origin: Point; rect: Rect }
  | { kind: "connect"; from: string; side: Side; to: Point; target: string | null }
  | { kind: "marquee"; origin: Point; to: Point; base: Set<string> };

interface Anim {
  x: Spring1;
  y: Spring1;
  w: Spring1;
  h: Spring1;
  hover: number;
  sel: number;
  rot: number;
  born: number;
}

interface Ghost {
  node: BoardNode;
  anim: Anim;
  removedAt: number;
}

interface TextLayout {
  key: string;
  layout: Layout;
}

/** The note being edited and the element its editor mounts in. */
export interface NoteEdit {
  id: string;
  host: HTMLElement;
  text: string;
}

const now = () => performance.now() / 1000;
const isField = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);

function newAnim(n: BoardNode, born: number, rise: number): Anim {
  return {
    x: { p: n.x, v: 0 },
    y: { p: n.y + rise, v: 0 },
    w: { p: n.w, v: 0 },
    h: { p: n.h, v: 0 },
    hover: 0,
    sel: 0,
    rot: 0,
    born,
  };
}

const animRect = (a: Anim): Rect => ({ x: a.x.p, y: a.y.p, w: a.w.p, h: a.h.p });

/** Draws one board on a 2D canvas and turns pointer and keyboard input into store edits. */
export class BoardView {
  private ctx: CanvasRenderingContext2D;
  private cam = { x: 0, y: 0, k: 1 };
  private zoomTarget: { k: number; ax: number; ay: number } | null = null;
  private flight: Flight | null = null;
  private vel = { x: 0, y: 0 };
  private w = 0;
  private h = 0;
  private dpr = 1;
  private raf = 0;
  private lastTick = 0;
  private selected = new Set<string>();
  private selectedEdges = new Set<string>();
  private hovered: string | null = null;
  private hoveredEdge: string | null = null;
  private hoveredPort: Side | null = null;
  private gesture: Gesture = { kind: "none" };
  private down: Point | null = null;
  private space = false;
  private gestureK = 1;
  private anim = new Map<string, Anim>();
  private edgeBorn = new Map<string, number>();
  private ghosts: Ghost[] = [];
  private lastSeen = new Map<string, BoardNode>();
  private text = new Map<string, TextLayout>();
  private editingId: string | null = null;
  private editor: HTMLDivElement;
  private assets: Assets | null = null;
  private offAssets: () => void = () => {};
  /** A note started or stopped being edited; the editor mounts in `host`. */
  onNoteEdit: ((edit: NoteEdit | null) => void) | null = null;
  /** The editor's current Markdown, read when the edit ends. */
  noteDraft: (() => string | null) | null = null;
  /** A click on a link in a note. */
  onOpenLink: ((href: string) => void) | null = null;
  private reduced = false;
  private renderMs: number[] = [];
  private visible = 0;
  private unsubscribe: () => void = () => {};
  private resizeObserver: ResizeObserver;
  private abort = new AbortController();
  private lastInput = -Infinity;
  /** When a trackpad wheel last moved the board, so a pan that crosses a scrolling node keeps panning. */
  private panWheelAt = -Infinity;
  private agents: AgentLayer;
  private following = true;
  private followSeq = 0;
  private trailTimer = 0;
  /** The person moved the camera, so the view stopped following the agent. */
  onFollowChange: ((on: boolean) => void) | null = null;
  private drops = new Map<string, { at: number; landed: boolean }>();
  private splashes: { x: number; y: number; at: number }[] = [];
  private live: LiveClient | null = null;
  private offLive: () => void = () => {};
  /** Rows each view and filter gets, and the filter conditions of this session. */
  readonly feeds = new Feeds();
  private entries = new Map<string, LiveEntry>();
  private readonly layerSession = new Map<string, boolean>();
  private pointer: Point | null = null;
  private hitKey: string | null = null;
  private liveBusy = false;
  private frames = 0;
  private busyWhy: string[] = [];
  private liveWhy: string[] = [];
  /** A query is running, so its "Consultando… N s" text needs a frame each second. */
  private clockWanted = false;
  private clockTimer = 0;
  /** The amber dot that runs from a map up to the filter its legend just wrote to. */
  private legendPulse: { edges: { id: string; up: boolean }[]; at: number } | null = null;
  /** The edges and filter node a hovered legend option writes to. */
  private linkHot: { edges: Set<string>; node: string } | null = null;
  private legendWrite: { filter: string; row: LegendRow; at: number } | null = null;
  private readonly rest = import.meta.env.DEV ? new RestGuard() : null;
  private frameDt = 0.016;
  private flowNeed: FlowNeed = "none";
  private flowClock = new FlowClock();
  private flowTimer = 0;
  private idleFlow = new IdleFlow();
  private edgeFeeds: { doc: BoardDoc | null; list: BoardEdge[]; byEdge: Map<string, Feed> } = { doc: null, list: [], byEdge: new Map() };
  private flows = { doc: null as BoardDoc | null, version: -1, second: -1, byQuery: new Map<string, FlowMode>() };
  private flowFrame = { t: 0, pass: -1, px: 1, reduced: false, night: false };
  private routes = new Map<string, CachedRoute>();
  private prep: PrepClient | null = null;
  private offPrep: () => void = () => {};
  private miniatures: Miniatures | null = null;
  private offMiniatures: () => void = () => {};
  private askedCapabilities = false;
  private bandGeo = new Map<string, BandGeo>();
  private stubGeo = new Map<string, { stub: Stub; rows: number }>();
  private widths = new EasedWidths();
  /** A click on a step's stub asked for its sheet on the rows left out. */
  onPrepSheet: ((id: string, tab: "out") => void) | null = null;
  /** A click on a table's miniature asked to open that board. */
  onOpenBoard: ((id: string) => void) | null = null;
  /** A data file is dragged over the window: sources that wait for a file or hold example rows get the accent ring. */
  private fileDrag = false;
  private mode: BoardMode = "edit";
  private basemaps: BasemapLayer | null = null;
  private ticking = false;
  private thumbing = false;
  /** Holds DOM elements with `data-node` that follow their node on screen. */
  overlay: HTMLElement | null = null;
  /** A node asked for its menu (right click) at client coordinates; it stays in the selection. */
  onNodeMenu: ((id: string, x: number, y: number) => void) | null = null;
  /** The empty board asked for its menu (right click) at a world point and client coordinates. */
  onBoardMenu: ((at: Point, x: number, y: number) => void) | null = null;
  /** Something asked for the component palette, for views of one query node or for a place on the board. */
  onPalette: ((request: { viewsOnly?: boolean; queryNodeId?: string; at?: Point }) => void) | null = null;
  /** A click on a view asked for an action outside the canvas, at client coordinates. */
  onNodeAction: ((id: string, action: NodeAction, x: number, y: number) => void) | null = null;
  private downClient = { x: 0, y: 0 };
  private frameListeners = new Set<() => void>();
  /** A view node was double-clicked or opened with Enter. */
  onNodeOpen: ((id: string) => void) | null = null;
  /** Connection name and type by id; null when the id does not exist here, undefined while unknown. */
  connectionOf: (id: string) => { name: string; type: string } | null | undefined = () => undefined;
  /** True while the editor of a query node holds text that has not run. */
  queryStale: (nodeId: string) => boolean = () => false;
  /** Cmd F (Ctrl F) on a selected map asked for its search box. */
  onMapSearch: ((id: string) => void) | null = null;

  constructor(
    private canvas: HTMLCanvasElement,
    private store: BoardStore,
    private onZoom: (percent: number) => void,
  ) {
    this.ctx = canvas.getContext("2d")!;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    this.reduced = motion.matches;
    motion.addEventListener("change", (e) => {
      this.reduced = e.matches;
      this.agents.reduced = e.matches;
    }, {
      signal: this.abort.signal,
    });
    window.addEventListener(THEME_EVENT, () => this.invalidate(), { signal: this.abort.signal });
    const offLogo = onLogoLoad(() => this.invalidate());
    this.abort.signal.addEventListener("abort", offLogo);
    const offKinds = onKindLoaded(() => this.invalidate());
    this.abort.signal.addEventListener("abort", offKinds);
    const offFeeds = this.feeds.subscribe(() => this.invalidate());
    this.abort.signal.addEventListener("abort", offFeeds);
    const idle = setTimeout(() => void loadAllKinds(), 2500);
    this.abort.signal.addEventListener("abort", () => clearTimeout(idle));
    this.agents = new AgentLayer(
      {
        rectOf: (id) => this.rectOf(id),
        view: () => ({ x: this.cam.x, y: this.cam.y, k: this.cam.k, w: this.w, h: this.h }),
        onAct: (step) => this.onAct(step),
      },
      () => this.invalidate(),
    );
    this.agents.reduced = this.reduced;
    this.editor = this.createEditor();
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas);
    this.resize();
    this.listen();
    this.watchPresence();
    this.setStore(store);
  }

  setStore(store: BoardStore) {
    this.commitEdit();
    this.unsubscribe();
    this.store = store;
    this.selected.clear();
    this.selectedEdges.clear();
    this.hovered = null;
    this.hoveredEdge = null;
    this.gesture = { kind: "none" };
    this.ghosts = [];
    this.agents.clear();
    this.drops.clear();
    this.splashes = [];
    this.anim.clear();
    this.edgeBorn.clear();
    this.flowClock.clear();
    this.routes.clear();
    this.text.clear();
    this.entries.clear();
    this.basemaps?.clear();
    const doc = store.get();
    this.lastSeen = new Map(Object.entries(doc.nodes));
    const t = now();
    const nodes = Object.values(doc.nodes).sort((a, b) => a.y - b.y || a.x - b.x);
    nodes.forEach((n, i) => {
      const delay = this.reduced ? -ENTER_S : Math.min(i * OPEN_STAGGER_S, OPEN_STAGGER_MAX_S);
      this.anim.set(n.id, newAnim(n, t + delay, 0));
    });
    for (const id of Object.keys(doc.edges)) this.edgeBorn.set(id, this.reduced ? -Infinity : t + 0.2);
    this.feeds.reset();
    this.unsubscribe = store.subscribe(() => {
      this.feeds.prune(this.store.get());
      this.syncAnim();
      if (this.agents.stale(this.store.get())) this.finishRuns(this.agents.fastForward(now()));
      this.invalidate();
    });
    this.fit(false);
  }

  /** In "view" the board keeps panning, zooming, selecting and reading its views, and stops taking edits. */
  setMode(mode: BoardMode) {
    if (this.mode === mode) return;
    this.mode = mode;
    this.feeds.reset();
    if (mode === "view") {
      for (const id of this.selected) if (this.hidden(this.store.get().nodes[id])) this.selected.delete(id);
      this.commitEdit();
      if (this.gesture.kind !== "pan") this.gesture = { kind: "none" };
      this.selectedEdges.clear();
      this.hoveredPort = null;
    }
    this.invalidate();
  }

  private can(action: BoardAction) {
    return can(this.mode, action);
  }

  /** Data nodes are not drawn in view mode (`presentation.ts`). */
  private hidden(n: BoardNode | undefined): boolean {
    return this.mode === "view" && isDataNode(n);
  }

  private shownNodes(): BoardNode[] {
    return Object.values(this.store.get().nodes).filter((n) => !this.hidden(n));
  }

  private edgeHidden(e: BoardEdge): boolean {
    return this.mode === "view" && !isShownEdge(this.store.get(), e);
  }

  /** The images notes of this project show. */
  setAssets(assets: Assets | null) {
    this.offAssets();
    this.assets = assets;
    this.offAssets = assets ? assets.onLoad(() => this.invalidate()) : () => {};
    this.invalidate();
  }

  getAssets(): Assets | null {
    return this.assets;
  }

  /** The live client whose readings this view draws. */
  setLive(live: LiveClient | null) {
    this.offLive();
    this.live = live;
    this.offLive = live ? live.subscribe(() => this.invalidate()) : () => {};
    this.invalidate();
  }

  /** The prep client whose state the source, step and table nodes and their bands show. */
  setPrep(prep: PrepClient | null) {
    this.offPrep();
    this.prep = prep;
    this.askedCapabilities = false;
    this.offPrep = prep ? prep.subscribe(() => this.invalidate()) : () => {};
    this.invalidate();
  }

  prepClient(): PrepClient | null {
    return this.prep;
  }

  /** The boards that read each table, with their pictures, for the table cards. */
  setMiniatures(m: Miniatures | null) {
    this.offMiniatures();
    this.miniatures = m;
    this.offMiniatures = m ? m.subscribe(() => this.invalidate()) : () => {};
    this.invalidate();
  }

  /** The tiled maps drawn under map nodes; the view places them each frame. */
  setBasemaps(layer: BasemapLayer | null) {
    this.basemaps?.destroy();
    this.basemaps = layer;
    this.invalidate();
  }

  basemapLayer(): BasemapLayer | null {
    return this.basemaps;
  }

  /** Draws now instead of on the next frame, so marks move with a map's camera in the same frame. */
  drawNow() {
    if (this.ticking) return this.invalidate();
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.tick(performance.now());
  }

  /** The pointer moved over an activated map, which takes the events the canvas would get. */
  hoverAt(client: { x: number; y: number } | null) {
    if (!client) {
      this.pointer = null;
      this.setHover(null, null, null);
      this.invalidate();
      return;
    }
    const p = this.local({ clientX: client.x, clientY: client.y });
    const w = this.toWorld(p.x, p.y);
    this.updateHover(w);
    this.pointer = w;
    this.trackLiveHover();
  }

  destroy() {
    this.basemaps?.destroy();
    this.commitEdit();
    this.offLive();
    this.offPrep();
    this.offMiniatures();
    this.unsubscribe();
    this.resizeObserver.disconnect();
    this.abort.abort();
    this.editor.remove();
    this.offAssets();
    cancelAnimationFrame(this.raf);
    clearTimeout(this.flowTimer);
    clearTimeout(this.trailTimer);
    clearTimeout(this.clockTimer);
  }

  fit(animate = true) {
    const nodes = this.shownNodes();
    let k = 1;
    let cx = 0;
    let cy = 0;
    if (nodes.length) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const n of nodes) {
        x0 = Math.min(x0, n.x);
        y0 = Math.min(y0, n.y);
        x1 = Math.max(x1, n.x + n.w);
        y1 = Math.max(y1, n.y + n.h);
      }
      const pad = 80;
      k = clamp(Math.min((this.w - pad * 2) / (x1 - x0), (this.visibleH() - pad * 2) / (y1 - y0)), MIN_K, 1);
      cx = (x0 + x1) / 2;
      cy = (y0 + y1) / 2;
    }
    this.aim(k, cx, cy, animate && !!this.w);
  }

  /** Overlays over the board in screen pixels: the title chip at the top, the composer and controls at the bottom. */
  private insets(): { top: number; bottom: number } {
    const stage = this.canvas.closest(".stage");
    if (!stage) return { top: 0, bottom: 0 };
    const c = this.canvas.getBoundingClientRect();
    let top = 0;
    let bottom = 0;
    for (const el of stage.querySelectorAll(":scope > .title")) {
      const r = el.getBoundingClientRect();
      if (r.height) top = Math.max(top, r.bottom - c.top);
    }
    for (const el of stage.querySelectorAll(":scope > .dock, :scope > .zoom")) {
      const r = el.getBoundingClientRect();
      if (r.height) bottom = Math.max(bottom, c.bottom - r.top);
    }
    const most = this.h * 0.35;
    return { top: clamp(top, 0, most), bottom: clamp(bottom, 0, most) };
  }

  /** Height of the board not covered by the title chip, the composer and the controls. */
  private visibleH(): number {
    const { top, bottom } = this.insets();
    return this.h - top - bottom;
  }

  /** Puts world point (cx, cy) at zoom k in the middle of the visible area, gliding there unless `animate` is false. */
  private aim(k: number, cx: number, cy: number, animate = true) {
    const { top, bottom } = this.insets();
    const dy = (top - bottom) / 2;
    this.zoomTarget = null;
    this.vel = { x: 0, y: 0 };
    if (animate && !this.reduced) {
      const from = this.toWorld(this.w / 2, this.h / 2);
      this.flight = planFlight([from.x, from.y, this.w / this.cam.k], [cx, cy - dy / k, this.w / k], now());
    } else {
      this.flight = null;
      this.cam = { k, x: this.w / 2 - cx * k, y: this.h / 2 + dy - cy * k };
      this.onZoom(Math.round(k * 100));
    }
    this.invalidate();
  }

  /** True while the person is using the board, so agent edits must not move the camera. */
  private interacting() {
    return this.gesture.kind !== "none" || !!this.editingId || this.down !== null || now() - this.lastInput < FOLLOW_QUIET_S;
  }

  /**
   * Brings the given nodes into view after an agent edit, unless the person is
   * using the board. Zooms out only as far as needed and never zooms in.
   */
  follow(ids: string[]) {
    if (!this.w || this.interacting()) return;
    const nodes = this.store.get().nodes;
    const box = bounds(ids.map((id) => nodes[id]).filter((n): n is BoardNode => !!n));
    if (!box) return;
    const k0 = this.cam.k;
    const { top, bottom } = this.insets();
    const visH = this.h - top - bottom;
    const view = { x: -this.cam.x / k0, y: (top - this.cam.y) / k0, w: this.w / k0, h: visH / k0 };
    const m = FOLLOW_PAD / k0;
    const inside =
      box.x >= view.x + m && box.y >= view.y + m && box.x + box.w <= view.x + view.w - m && box.y + box.h <= view.y + view.h - m;
    if (inside) return;
    const all = bounds([box, ...this.visibleNodes()]) ?? box;
    const target = all.w * k0 <= this.w - FOLLOW_PAD * 2 && all.h * k0 <= visH - FOLLOW_PAD * 2 ? all : box;
    const k = clamp(Math.min(k0, (this.w - FOLLOW_PAD * 2) / target.w, (visH - FOLLOW_PAD * 2) / target.h), MIN_K, 1);
    this.aim(k, target.x + target.w / 2, target.y + target.h / 2);
  }

  revealNote(id: string) {
    if (!this.store.get().nodes[id]) return;
    this.selectOnly([id]);
    this.follow([id]);
    this.invalidate();
  }

  /**
   * The agent's first note: it drops in from above with squash and stretch, splashes a little
   * ink where it lands, and the camera settles on it. Plain follow under reduced motion.
   */
  celebrate(id: string) {
    const n = this.store.get().nodes[id];
    const a = this.anim.get(id);
    if (!n || !a) return;
    if (this.reduced) {
      this.follow([id]);
      return;
    }
    const t = now();
    a.y.p = n.y - DROP_FROM;
    a.y.v = 0;
    a.born = t;
    this.drops.set(id, { at: t, landed: false });
    const k = this.cam.k;
    const from = this.toWorld(this.w / 2, this.h / 2);
    this.zoomTarget = null;
    this.vel = { x: 0, y: 0 };
    this.flight = planFlight([from.x, from.y, this.w / k], [n.x + n.w / 2, n.y + n.h / 2, this.w / Math.min(k, 1)], t);
    this.invalidate();
  }

  /** The agents to draw, from the app's presence hub. */
  setPresence(hub: PresenceHub | null) {
    this.agents.setHub(hub);
    this.invalidate();
  }

  /** Keeps the agent's work in view; the person moving the camera turns it off. */
  setFollow(on: boolean) {
    if (this.following === on) return;
    this.following = on;
    this.followSeq = on ? -1 : (this.agents.focus?.seq ?? 0);
    this.onFollowChange?.(on);
  }

  private manualCamera() {
    this.setFollow(false);
  }

  /**
   * Plays an agent's patch back on the board, already applied to the store: each change
   * is held at its old look until the agent's cursor reaches it, then tweened in.
   */
  playAgent(key: string, before: BoardDoc, order: string[], summary: string): Playback {
    const after = this.store.get();
    const pb = planPlayback(before, after, order, this.reduced);
    const t0 = now();
    const done = pb.steps.length === 1 ? pb.steps[0].done : summary;
    this.finishRuns(this.agents.start(key, pb, t0, { before, after }, done));
    for (const s of pb.steps) this.holdStep(s, t0 + s.act);
    this.invalidate();
    return pb;
  }

  /** Keeps a created node hidden, a deleted one shown and a new edge undrawn until `at`. */
  private holdStep(s: PlayStep, at: number) {
    if (s.kind === "create" && s.nodeId) {
      const a = this.anim.get(s.nodeId);
      if (a) a.born = at;
    } else if (s.kind === "delete") {
      for (const g of this.ghosts) if (g.node.id === s.nodeId) g.removedAt = at;
    } else if (s.kind === "connect" && s.edgeId) {
      this.edgeBorn.set(s.edgeId, -Infinity);
    }
  }

  /** Playbacks cut short: everything they still held shows its final state now. */
  private finishRuns(runs: { pb: Playback }[]) {
    const t = now();
    for (const r of runs) for (const s of r.pb.steps) this.settleStep(s, t);
  }

  private settleStep(s: PlayStep, t: number) {
    if (s.kind === "create" && s.nodeId) {
      const a = this.anim.get(s.nodeId);
      if (a && a.born > t) a.born = t - ENTER_S;
    } else if (s.kind === "delete") {
      for (const g of this.ghosts) if (g.node.id === s.nodeId && g.removedAt > t) g.removedAt = t - EXIT_S;
    }
  }

  /** A step's change started showing: flash a node's editor and keep it in view when following. */
  private onAct(step: PlayStep) {
    if (!step.nodeId) return;
    if (step.pulse && this.overlay) {
      const el = this.overlay.querySelector<HTMLElement>(`:scope > [data-node="${CSS.escape(step.nodeId)}"]`);
      if (el && !this.reduced) {
        el.classList.remove("agent-flash");
        requestAnimationFrame(() => el.classList.add("agent-flash"));
      }
    }
  }

  /** Moves the camera to an agent's cursor. */
  flyToAgent(key: string) {
    const p = this.agents.cursorOf(key);
    if (p) this.flyToRect({ x: p.x - 120, y: p.y - 80, w: 240, h: 160 }, true);
  }

  /** Moves the camera to some nodes, as when the person picks an entry of the agent's history. */
  flyToNodes(ids: string[]) {
    const nodes = this.store.get().nodes;
    const box = bounds(ids.map((id) => nodes[id]).filter((n): n is BoardNode => !!n));
    if (box) this.flyToRect(box, true);
  }

  /**
   * Brings a rectangle into view with a gentle move: only when it is off screen or too small
   * to read, never zooming in more than twice at once nor past 100 %.
   */
  private flyToRect(r: Rect, always: boolean) {
    if (!this.w) return;
    const k0 = this.cam.k;
    const pad = FOLLOW_EDGE;
    const { top, bottom } = this.insets();
    const fitK = Math.min((this.w - pad * 2) / r.w, (this.h - top - bottom - pad * 2) / r.h);
    const sx = this.cam.x + r.x * k0;
    const sy = this.cam.y + r.y * k0;
    const inside = sx >= pad && sy >= top + pad && sx + r.w * k0 <= this.w - pad && sy + r.h * k0 <= this.h - bottom - pad;
    const small = r.w * k0 < FOLLOW_SMALL_PX && r.h * k0 < FOLLOW_SMALL_PX;
    if (inside && !small && !always) return;
    let k = k0;
    if (fitK < k0) k = fitK;
    else if (small) k = Math.min(1, k0 * 2, fitK);
    k = clamp(k, MIN_K, MAX_K);
    this.aim(k, r.x + r.w / 2, r.y + r.h / 2);
  }

  private followAgent() {
    const f = this.agents.focus;
    if (!this.following || !f || f.seq === this.followSeq || this.interacting()) return;
    this.followSeq = f.seq;
    this.flyToRect(f.rect, false);
  }

  /** A node or ghost as drawn now. */
  private rectOf(id: string): Rect | null {
    const a = this.anim.get(id) ?? this.ghosts.find((g) => g.node.id === id)?.anim;
    return a ? animRect(a) : null;
  }

  private visibleNodes(): BoardNode[] {
    const k = this.cam.k;
    const view = { x: -this.cam.x / k, y: -this.cam.y / k, w: this.w / k, h: this.h / k };
    return this.shownNodes().filter(
      (n) => n.x < view.x + view.w && n.x + n.w > view.x && n.y < view.y + view.h && n.y + n.h > view.y,
    );
  }

  /** The world point at the centre of the view. */
  center(): Point {
    return this.toWorld(this.w / 2, this.h / 2);
  }

  /** The query or filter node when it is the only selected node. */
  selectedQueryNode(): string | null {
    const n = this.single();
    return n && (isQueryNode(n) || isFilterNode(n)) ? n.id : null;
  }

  /** Adds an empty note at the centre of the view and starts editing it. */
  addNoteAtCenter() {
    this.addNoteAt(this.center());
  }

  /** Adds an empty note centred on a world point and starts editing it. */
  addNoteAt(c: Point) {
    let id = "";
    this.store.edit((d) => {
      const n = noteNode(c.x, c.y, topZ(d) + 1);
      id = n.id;
      d.nodes[n.id] = n;
    });
    this.selectOnly([id]);
    this.startEdit(id);
  }

  /** A free spot for a rect near (x, y), moving right past the nodes it would overlap. */
  private freeSpot(rect: Rect, doc: BoardDoc): Rect {
    const spot = { ...rect };
    const others = Object.values(doc.nodes);
    for (let i = 0; i < 50; i++) {
      const hit = others.find((n) => intersects(n, { x: spot.x - 20, y: spot.y - 20, w: spot.w + 40, h: spot.h + 40 }));
      if (!hit) break;
      spot.x = hit.x + hit.w + 40;
    }
    return spot;
  }

  /** Adds an open query node and one view connected to it at the centre of the view, as one step. */
  addQueryWithView(queryId: string, query: BoardQuery, view: LiveView, c = this.center()): { queryNode: string; view: string } {
    const size = kindOf(view.kind)?.size ?? { w: 360, h: 220 };
    const total = { x: c.x - (OPEN.w + VIEW_GAP + size.w) / 2, y: c.y - OPEN.h / 2, w: OPEN.w + VIEW_GAP + size.w, h: OPEN.h };
    const spot = this.freeSpot(total, this.store.get());
    const ids = { queryNode: "", view: "" };
    this.store.edit((d) => {
      d.queries[queryId] = query;
      const q = queryNode(queryId, spot.x, spot.y, topZ(d) + 1, true);
      const v = viewNode(view, spot.x + q.w + VIEW_GAP, spot.y, size.w, size.h, topZ(d) + 2);
      d.nodes[q.id] = q;
      d.nodes[v.id] = v;
      const e = newId("e");
      d.edges[e] = { id: e, from: q.id, to: v.id };
      ids.queryNode = q.id;
      ids.view = v.id;
    });
    this.selectOnly([ids.queryNode]);
    this.focusNode(ids.queryNode, true);
    return ids;
  }

  /** Adds the nodes `make` builds, centred on a world point where they fit, in one step. */
  addTemplate(make: (x: number, y: number, z: number) => Template, c = this.center()): string[] {
    const { size } = make(0, 0, 0);
    const spot = this.freeSpot({ x: c.x - size.w / 2, y: c.y - size.h / 2, ...size }, this.store.get());
    const ids: string[] = [];
    this.store.edit((d) => {
      const t = make(spot.x, spot.y, topZ(d) + 1);
      Object.assign(d.queries, t.queries);
      for (const n of t.nodes) {
        d.nodes[n.id] = n;
        ids.push(n.id);
      }
      for (const e of t.edges) d.edges[e.id] = e;
    });
    this.selectOnly(ids);
    this.flyToNodes(ids);
    return ids;
  }

  /** Adds an open query node alone, centred on a world point. */
  addQuery(queryId: string, query: BoardQuery, c = this.center()): string {
    const spot = this.freeSpot({ x: c.x - OPEN.w / 2, y: c.y - OPEN.h / 2, w: OPEN.w, h: OPEN.h }, this.store.get());
    let id = "";
    this.store.edit((d) => {
      d.queries[queryId] = query;
      const q = queryNode(queryId, spot.x, spot.y, topZ(d) + 1, true);
      d.nodes[q.id] = q;
      id = q.id;
    });
    this.selectOnly([id]);
    this.focusNode(id, true);
    return id;
  }

  /** Adds another view of a query or filter node, below its other views. */
  addView(queryNodeId: string, view: LiveView): string {
    const doc = this.store.get();
    const source = doc.nodes[queryNodeId];
    if (!isQueryNode(source) && !isFilterNode(source)) return "";
    const size = kindOf(view.kind)?.size ?? { w: 360, h: 220 };
    const spot = nextViewSpot(doc, source, size);
    let id = "";
    this.store.edit((d) => {
      const v = viewNode(view, spot.x, spot.y, spot.w, spot.h, topZ(d) + 1);
      d.nodes[v.id] = v;
      const e = newId("e");
      d.edges[e] = { id: e, from: queryNodeId, to: v.id };
      id = v.id;
    });
    this.follow([id]);
    this.selectOnly([id]);
    this.invalidate();
    return id;
  }

  /** Opens or folds a query node; opening it at a small zoom flies to a readable one. */
  /** Opens or folds a query or prep node. */
  toggleQuery(id: string, open?: boolean) {
    const n = this.store.get().nodes[id];
    if (!isFoldable(n)) return;
    const next = open ?? !isExpanded(n);
    this.store.edit((d) => {
      setExpanded(d.nodes[id], next);
      if (next && d.nodes[id].z < topZ(d)) d.nodes[id].z = topZ(d) + 1;
    });
    if (next) this.focusNode(id, false);
  }

  /** Brings a node to a zoom where its editor reads well, unless it already does. */
  focusNode(id: string, always: boolean) {
    const n = this.store.get().nodes[id];
    if (!n || !this.w) return;
    const fits = n.w * this.cam.k <= this.w - 80 && n.h * this.cam.k <= this.h - 80;
    if (!always && this.cam.k >= 0.85 && fits) return;
    const k = clamp(Math.min(1, (this.w - 120) / n.w, (this.visibleH() - 120) / n.h), READABLE_K, 1);
    this.aim(k, n.x + n.w / 2, n.y + n.h / 2);
  }

  /** The drawing state of a live node, with its parsed spec and model. */
  liveEntry(id: string): LiveEntry | undefined {
    return this.entries.get(id);
  }

  /** What an export of this board reads: this session's filters, legends and layers, and where its maps look. */
  exportSource(): BoardSource {
    const maps = this.basemaps;
    const doc = this.store.get();
    const session = new Map(this.layerSession);
    return {
      doc,
      live: this.live,
      feeds: this.feeds,
      layerVisible: (m, src) => session.get(`${m}\u0000${src}`) ?? savedLayerVisible(doc, m, src),
      images: this.assets ?? undefined,
      maps: maps ? { token: maps.tokenNow(), camera: (id) => maps.cameraOf(id) } : undefined,
      prep: this.prep ? { nodeState: (b, id) => this.prep!.nodeState(b, id), readers: (name) => this.miniatures?.looks(name, CARD) ?? [] } : undefined,
    };
  }

  selectedIds(): string[] {
    return [...this.selected].filter((id) => this.store.get().nodes[id]);
  }

  /** Draws node `id` fitted and centred in a `w` × `h` box of `target`'s current transform, at the detail that size gives. */
  drawThumb(target: CanvasRenderingContext2D, id: string, w: number, h: number, dpr: number): boolean {
    const n = this.store.get().nodes[id];
    if (!n) return false;
    const s = Math.min(w / n.w, h / n.h);
    const saved = { ctx: this.ctx, k: this.cam.k, dpr: this.dpr, hovered: this.hovered };
    this.ctx = target;
    this.cam.k = Math.max(s, THUMB_MIN_K);
    this.dpr = dpr;
    this.hovered = null;
    this.thumbing = true;
    try {
      target.save();
      target.translate((w - n.w * s) / 2, (h - n.h * s) / 2);
      target.scale(s, s);
      this.drawNode(n, n.w, n.h, 1 / s, 0, 0);
      target.restore();
    } finally {
      this.ctx = saved.ctx;
      this.cam.k = saved.k;
      this.dpr = saved.dpr;
      this.hovered = saved.hovered;
      this.thumbing = false;
    }
    return true;
  }

  select(id: string) {
    if (!this.store.get().nodes[id]) return;
    this.selectOnly([id]);
    this.invalidate();
  }

  /** Selects a node and moves the camera to it. */
  showNode(id: string) {
    if (!this.store.get().nodes[id]) return;
    this.selectOnly([id]);
    this.flyToNodes([id]);
    this.invalidate();
  }

  /** The board point under a point in client coordinates. */
  worldAt(client: { x: number; y: number }): Point {
    const p = this.local({ clientX: client.x, clientY: client.y });
    return this.toWorld(p.x, p.y);
  }

  /** The topmost source node shown at board point `p`. */
  sourceAt(p: Point): string | null {
    const hit = this.sorted().reverse().find((n) => {
      const a = this.anim.get(n.id);
      return a && p.x >= a.x.p && p.x <= a.x.p + a.w.p && p.y >= a.y.p && p.y <= a.y.p + a.h.p;
    });
    return hit?.kind === "source" ? hit.id : null;
  }

  /** While a data file is dragged over the window. */
  setFileDrag(on: boolean) {
    if (this.fileDrag === on) return;
    this.fileDrag = on;
    this.invalidate();
  }

  zoomBy(factor: number) {
    this.manualCamera();
    this.zoomAt(this.w / 2, this.h / 2, factor);
  }

  deleteSelected() {
    const nodes = [...this.selected];
    const edges = [...this.selectedEdges];
    if (!nodes.length && !edges.length) return;
    this.store.edit((d) => {
      for (const id of nodes) delete d.nodes[id];
      for (const id of edges) delete d.edges[id];
      for (const [edgeId, e] of Object.entries(d.edges)) {
        if (!d.nodes[e.from] || !d.nodes[e.to]) delete d.edges[edgeId];
      }
      dropUnusedQueries(d);
    });
  }

  stats(): PerfStats {
    const sorted = this.renderMs.slice().sort((a, b) => a - b);
    const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
    return {
      renders: sorted.length,
      frames: this.frames,
      busy: [...this.busyWhy],
      p50: q(0.5),
      p95: q(0.95),
      visible: this.visible,
      total: Object.keys(this.store.get().nodes).length,
      zoom: this.cam.k,
      dpr: this.dpr,
    };
  }

  private syncAnim() {
    const { nodes, edges } = this.store.get();
    const t = now();
    for (const n of Object.values(nodes)) {
      if (!this.anim.has(n.id)) {
        this.anim.set(n.id, newAnim(n, this.reduced ? t - ENTER_S : t, this.reduced ? 0 : ENTER_RISE));
      }
    }
    for (const [id, a] of this.anim) {
      if (nodes[id]) continue;
      this.anim.delete(id);
      this.text.delete(id);
      this.entries.delete(id);
      if (this.hovered === id) this.hovered = null;
      const last = this.lastSeen.get(id);
      if (last && !this.reduced) this.ghosts.push({ node: last, anim: a, removedAt: t });
    }
    for (const id of Object.keys(edges)) if (!this.edgeBorn.has(id)) this.edgeBorn.set(id, this.reduced ? -Infinity : t);
    for (const id of this.edgeBorn.keys()) if (!edges[id]) this.edgeBorn.delete(id);
    for (const id of this.selected) if (!nodes[id]) this.selected.delete(id);
    for (const id of this.selectedEdges) if (!edges[id]) this.selectedEdges.delete(id);
    if (this.hoveredEdge && !edges[this.hoveredEdge]) this.hoveredEdge = null;
    if (this.editingId && !nodes[this.editingId]) this.cancelEdit();
    this.lastSeen = new Map(Object.entries(nodes));
    this.ghosts = this.ghosts.filter((g) => !nodes[g.node.id]);
  }

  private toWorld(sx: number, sy: number) {
    return { x: (sx - this.cam.x) / this.cam.k, y: (sy - this.cam.y) / this.cam.k };
  }

  private local(e: { clientX: number; clientY: number }) {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private stopCamera() {
    this.flight = null;
    this.zoomTarget = null;
    this.vel = { x: 0, y: 0 };
  }

  private zoomAt(sx: number, sy: number, factor: number) {
    this.flight = null;
    this.vel = { x: 0, y: 0 };
    const base = this.zoomTarget?.k ?? this.cam.k;
    const k = clamp(base * factor, MIN_K, MAX_K);
    if (this.reduced) {
      this.zoomTarget = null;
      this.setZoom(sx, sy, k);
    } else {
      this.zoomTarget = { k, ax: sx, ay: sy };
    }
    this.invalidate();
  }

  private setZoom(sx: number, sy: number, k: number) {
    const w = this.toWorld(sx, sy);
    this.cam.k = clamp(k, MIN_K, MAX_K);
    this.cam.x = sx - w.x * this.cam.k;
    this.cam.y = sy - w.y * this.cam.k;
    this.onZoom(Math.round(this.cam.k * 100));
  }

  private resize() {
    const r = this.canvas.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const first = this.w === 0;
    // Keep the same world point at the centre when the window changes size.
    if (!first) {
      this.cam.x += (r.width - this.w) / 2;
      this.cam.y += (r.height - this.h) / 2;
    }
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.w = r.width;
    this.h = r.height;
    this.canvas.width = Math.round(r.width * this.dpr);
    this.canvas.height = Math.round(r.height * this.dpr);
    if (first) this.fit(false);
    this.invalidate();
  }

  private sorted(): BoardNode[] {
    return this.shownNodes().sort((a, b) => a.z - b.z);
  }

  private single(): BoardNode | null {
    if (this.selected.size !== 1 || this.editingId) return null;
    const [id] = this.selected;
    return this.store.get().nodes[id] ?? null;
  }

  /** The only selected node, when it can be resized: a folded query node keeps its size. */
  private resizable(): BoardNode | null {
    if (!this.can("resize")) return null;
    const one = this.single();
    return one && !(isFoldable(one) && !isExpanded(one)) ? one : null;
  }

  /** The note whose connection ports are live: the hovered one, else the only selected one. */
  private portNode(): BoardNode | null {
    if (this.editingId || !this.can("connect")) return null;
    const nodes = this.store.get().nodes;
    return (this.hovered && nodes[this.hovered]) || this.single();
  }

  private hitEdge(p: Point): string | null {
    const { nodes, edges } = this.store.get();
    const tol = EDGE_TOL / this.cam.k;
    let best: string | null = null;
    let bestD = tol;
    for (const e of Object.values(edges)) {
      const a = nodes[e.from];
      const b = nodes[e.to];
      if (!a || !b || this.edgeHidden(e)) continue;
      const g = this.bandGeo.get(e.id);
      const d = g ? distanceToRoute(g.r, p) - Math.max(0, g.w / 2 - tol) : distanceToRoute(route(a, b), p);
      if (d <= bestD) {
        bestD = d;
        best = e.id;
      }
    }
    return best;
  }

  private selectOnly(nodes: string[], edges: string[] = []) {
    this.selected = new Set(nodes);
    this.selectedEdges = new Set(edges);
  }

  private setHover(node: string | null, edge: string | null, port: Side | null) {
    if (node === this.hovered && edge === this.hoveredEdge && port === this.hoveredPort) return;
    this.hovered = node;
    this.hoveredEdge = edge;
    this.hoveredPort = port;
    this.invalidate();
  }

  private updateHover(p: Point) {
    const c = this.canvas;
    if (this.space) {
      c.style.cursor = "grab";
      return;
    }
    const k = this.cam.k;
    const one = this.resizable();
    const corner = one ? hitCorner(one, p, CORNER_TOL / k) : null;
    if (corner) {
      this.setHover(one!.id, null, null);
      c.style.cursor = corner === "nw" || corner === "se" ? "nwse-resize" : "nesw-resize";
      return;
    }
    const port = this.portNode();
    const side = port ? hitSide(port, p, PORT_OFFSET / k, PORT_TOL / k) : null;
    if (port && side) {
      this.setHover(port.id, null, side);
      c.style.cursor = "crosshair";
      return;
    }
    const n = topHit(this.sorted(), p);
    const edge = n ? null : this.hitEdge(p);
    this.setHover(n?.id ?? null, edge, null);
    c.style.cursor = !n && !edge && this.stubHit(p) ? "pointer" : this.restCursor(n, edge, p);
  }

  private restCursor(n: BoardNode | null | undefined, edge: string | null, p: Point): string {
    if (!n) return edge ? "pointer" : "default";
    if (this.noteHit(n.id, p) || this.prepHitAt(n.id, p)) return "pointer";
    return this.can("move") ? "grab" : "default";
  }

  private listen() {
    const c = this.canvas;
    const opts = { signal: this.abort.signal };

    c.addEventListener("pointerdown", (e) => this.onDown(e), opts);
    c.addEventListener("pointermove", (e) => this.onMove(e), opts);
    c.addEventListener("pointerup", () => this.onUp(), opts);
    c.addEventListener("pointercancel", () => this.onUp(), opts);
    c.addEventListener(
      "pointerleave",
      () => {
        this.pointer = null;
        this.agents.pointer = null;
        this.trackLiveHover();
        if (this.gesture.kind === "none") this.setHover(null, null, null);
      },
      opts,
    );

    c.addEventListener(
      "dblclick",
      (e) => {
        const p = this.local(e);
        const w = this.toWorld(p.x, p.y);
        const hit = topHit(this.sorted(), w);
        if (hit && isFoldable(hit)) {
          this.toggleQuery(hit.id);
          return;
        }
        if (hit && isLive(hit)) {
          if (this.can("editView")) this.onNodeOpen?.(hit.id);
          return;
        }
        if (hit) {
          if (this.can("editText")) this.startEdit(hit.id);
          return;
        }
        if (!this.can("add")) return;
        let id = "";
        this.store.edit((d) => {
          const n = noteNode(w.x, w.y, topZ(d) + 1);
          id = n.id;
          d.nodes[n.id] = n;
        });
        this.selectOnly([id]);
        this.startEdit(id);
      },
      opts,
    );

    c.addEventListener("wheel", (e) => this.wheel(e), { passive: false, signal: this.abort.signal });

    // WebKit (Safari and the macOS desktop shell) reports a trackpad pinch as
    // gesture events, not as ctrl+wheel.
    c.addEventListener("gesturestart", (e) => this.gestureStart(e), opts);
    c.addEventListener("gesturechange", (e) => this.gestureChange(e), opts);
    c.addEventListener(
      "contextmenu",
      (e) => {
        e.preventDefault();
        const p = this.local(e);
        const at = this.toWorld(p.x, p.y);
        const hit = topHit(this.sorted(), at);
        if (!hit) {
          if (this.can("add")) this.onBoardMenu?.(at, e.clientX, e.clientY);
          return;
        }
        if (!this.selected.has(hit.id)) this.selectOnly([hit.id]);
        this.invalidate();
        this.onNodeMenu?.(hit.id, e.clientX, e.clientY);
      },
      opts,
    );

    window.addEventListener("keydown", (e) => this.onKey(e), opts);
    window.addEventListener(
      "keyup",
      (e) => {
        if (e.code !== "Space") return;
        this.space = false;
        if (this.gesture.kind === "none") c.style.cursor = "default";
      },
      opts,
    );
    window.addEventListener("blur", () => (this.space = false), opts);
  }

  /** Lets wheel and pinch over the node overlays move the board, except inside a field that scrolls. */
  setOverlay(el: HTMLElement | null) {
    this.overlay = el;
    if (!el) return;
    const opts = { signal: this.abort.signal };
    el.addEventListener(
      "wheel",
      (e) => {
        const inside = e.target instanceof Element ? e.target.closest("[data-scroll]") : null;
        if (inside && !e.ctrlKey && !e.metaKey && scrollsAlong(inside, e)) return;
        this.wheel(e);
      },
      { passive: false, signal: this.abort.signal },
    );
    el.addEventListener("gesturestart", (e) => this.gestureStart(e), opts);
    el.addEventListener("gesturechange", (e) => this.gestureChange(e), opts);
  }

  private gestureStart(e: Event) {
    e.preventDefault();
    this.manualCamera();
    this.stopCamera();
    this.gestureK = this.cam.k;
  }

  private gestureChange(e: Event) {
    e.preventDefault();
    const g = e as Event & { scale: number; clientX: number; clientY: number };
    const p = this.local(g);
    this.setZoom(p.x, p.y, this.gestureK * g.scale);
    this.invalidate();
  }

  private wheel(e: WheelEvent) {
    e.preventDefault();
    let lines = 1;
    if (e.deltaMode === 1) lines = 33;
    else if (e.deltaMode === 2) lines = this.h;
    const trackpad = e.deltaMode === 0 && (e.deltaX !== 0 || !Number.isInteger(e.deltaY) || Math.abs(e.deltaY) < 40);
    if (!e.ctrlKey && !e.metaKey && this.scrollsNode(e, trackpad) && this.scrollLive(e.deltaY * lines)) return;
    this.manualCamera();
    this.lastInput = now();
    const p = this.local(e);
    if (e.ctrlKey || e.metaKey) {
      this.zoomAt(p.x, p.y, Math.exp(-e.deltaY * lines * 0.0105));
    } else if (trackpad) {
      this.panWheelAt = now();
      this.stopCamera();
      this.cam.x -= e.deltaX;
      this.cam.y -= e.deltaY;
      this.invalidate();
    } else {
      this.zoomAt(p.x, p.y, Math.exp(-e.deltaY * lines * 0.0016));
    }
  }

  private onDown(e: PointerEvent) {
    const c = this.canvas;
    this.lastInput = now();
    this.commitEdit();
    this.stopCamera();
    const p = this.local(e);
    const w = this.toWorld(p.x, p.y);
    this.down = p;
    this.downClient = { x: e.clientX, y: e.clientY };
    c.setPointerCapture(e.pointerId);

    const agent = e.button === 0 ? this.agents.indicatorAt(p, now()) : null;
    if (agent) {
      this.flyToAgent(agent);
      return;
    }
    if (e.button === 1 || (e.button === 0 && this.space)) {
      this.panFrom(p);
      return;
    }
    if (e.button !== 0) return;

    const k = this.cam.k;
    const one = this.resizable();
    const corner = one ? hitCorner(one, w, CORNER_TOL / k) : null;
    if (one && corner) {
      const start = { x: one.x, y: one.y, w: one.w, h: one.h };
      this.gesture = { kind: "resize", id: one.id, corner, start, origin: w, rect: start };
      return;
    }

    const port = this.portNode();
    const side = port ? hitSide(port, w, PORT_OFFSET / k, PORT_TOL / k) : null;
    if (port && side) {
      this.gesture = { kind: "connect", from: port.id, side, to: w, target: null };
      c.style.cursor = "crosshair";
      return;
    }

    const node = topHit(this.sorted(), w);
    if (node) {
      const cut = this.agents.cancel(node.id);
      if (cut) this.settleStep(cut, now());
      if (!this.can("move")) {
        this.selectOnly([node.id]);
        this.gesture = { kind: "move", ids: [], start: new Map(), origin: w, dx: 0, dy: 0, moved: false, clickId: node.id };
        this.invalidate();
        return;
      }
      if (e.shiftKey) {
        if (this.selected.has(node.id)) this.selected.delete(node.id);
        else this.selected.add(node.id);
      } else if (!this.selected.has(node.id)) {
        this.selectOnly([node.id]);
      }
      const ids = [...this.selected];
      if (this.selected.has(node.id)) {
        const nodes = this.store.get().nodes;
        this.gesture = {
          kind: "move",
          ids,
          start: new Map(ids.map((id) => [id, { x: nodes[id].x, y: nodes[id].y }])),
          origin: w,
          dx: 0,
          dy: 0,
          moved: false,
          clickId: e.shiftKey ? null : node.id,
        };
        c.style.cursor = "grabbing";
      } else {
        this.gesture = { kind: "none" };
      }
      this.invalidate();
      return;
    }

    const stub = this.stubHit(w);
    if (stub) {
      this.selectOnly([stub]);
      this.toggleQuery(stub, true);
      this.onPrepSheet?.(stub, "out");
      this.gesture = { kind: "none" };
      this.invalidate();
      return;
    }

    const edge = this.hitEdge(w);
    if (edge) {
      if (e.shiftKey) {
        if (this.selectedEdges.has(edge)) this.selectedEdges.delete(edge);
        else this.selectedEdges.add(edge);
      } else this.selectOnly([], [edge]);
      this.gesture = { kind: "none" };
      this.invalidate();
      return;
    }

    if (!e.shiftKey) this.selectOnly([]);
    if (!this.can("move")) {
      this.panFrom(p);
      return;
    }
    this.gesture = { kind: "marquee", origin: w, to: w, base: new Set(this.selected) };
    this.invalidate();
  }

  private panFrom(p: Point) {
    this.manualCamera();
    this.gesture = { kind: "pan", x: p.x, y: p.y, t: performance.now() };
    this.canvas.style.cursor = "grabbing";
    this.invalidate();
  }

  private onMove(e: PointerEvent) {
    const p = this.local(e);
    this.agents.pointer = p;
    const w = this.toWorld(p.x, p.y);
    const g = this.gesture;
    const far = !!this.down && Math.hypot(p.x - this.down.x, p.y - this.down.y) > DRAG_THRESHOLD;
    switch (g.kind) {
      case "none":
        if (!this.down) {
          this.updateHover(w);
          this.pointer = w;
          this.trackLiveHover();
        }
        return;
      case "pan":
        this.panMove(g, p);
        break;
      case "move":
        if (far && !this.can("move")) {
          this.panFrom(p);
          this.cam.x += p.x - this.down!.x;
          this.cam.y += p.y - this.down!.y;
          return;
        }
        this.dragMove(g, w, far);
        break;
      case "resize":
        g.rect = resizeRect(g.start, g.corner, w.x - g.origin.x, w.y - g.origin.y);
        break;
      case "connect": {
        g.to = w;
        const hit = topHit(this.sorted(), w);
        g.target = hit && !edgeBlocked(this.store.get().edges, g.from, hit.id) ? hit.id : null;
        this.hovered = g.target;
        break;
      }
      case "marquee":
        g.to = w;
        if (far) {
          const area = rectFrom(g.origin, w);
          this.selected = new Set([...g.base, ...marquee(this.shownNodes(), area)]);
        }
        break;
    }
    this.invalidate();
  }

  private panMove(g: Extract<Gesture, { kind: "pan" }>, p: Point) {
    const t = performance.now();
    const dx = p.x - g.x;
    const dy = p.y - g.y;
    const dt = Math.max(1, t - g.t);
    this.cam.x += dx;
    this.cam.y += dy;
    this.vel.x += ((dx / dt) * 1000 - this.vel.x) * 0.5;
    this.vel.y += ((dy / dt) * 1000 - this.vel.y) * 0.5;
    Object.assign(g, { x: p.x, y: p.y, t });
  }

  private dragMove(g: Extract<Gesture, { kind: "move" }>, w: Point, far: boolean) {
    if (far) g.moved = true;
    if (g.moved) {
      g.dx = w.x - g.origin.x;
      g.dy = w.y - g.origin.y;
    }
  }

  private endMove(g: Extract<Gesture, { kind: "move" }>) {
    if (g.moved) {
      this.store.edit((d) => {
        let z = topZ(d);
        const order = g.ids.filter((id) => d.nodes[id]).sort((a, b) => d.nodes[a].z - d.nodes[b].z);
        for (const id of order) {
          const n = d.nodes[id];
          const s = g.start.get(id)!;
          n.x = Math.round(s.x + g.dx);
          n.y = Math.round(s.y + g.dy);
          n.z = ++z;
        }
      });
    } else if (g.clickId) {
      if (this.selected.size > 1) this.selectOnly([g.clickId]);
      const took = this.clickLive(g.clickId);
      this.clickNote(g.clickId, g.origin);
      this.clickPrep(g.clickId, g.origin);
      if (!took) this.activateMap(g.clickId, g.origin);
    }
  }

  /** The step whose stub or "N fuera" pill is under world point `p`. */
  private stubHit(p: Point): string | null {
    const tol = EDGE_TOL / this.cam.k;
    for (const [id, s] of this.stubGeo) if (hitStub(s.stub, s.rows, p, tol)) return id;
    return null;
  }

  /** What a click at world point `p` on prep node `id` asks for. */
  private prepHitAt(id: string, p: Point): ReturnType<typeof prepHit> {
    const n = this.store.get().nodes[id];
    const a = this.anim.get(id);
    if (!isPrepNode(n) || !a || !this.prep || !this.can("interact")) return null;
    return prepHit(this.prepLook(n, a.w.p, a.h.p, 1 / this.cam.k), { x: p.x - a.x.p, y: p.y - a.y.p });
  }

  /** A click on a source's "Descargar" downloads the data engine; one on a table's miniature opens that board. */
  private clickPrep(id: string, at: Point) {
    const hit = this.prepHitAt(id, at);
    if (hit === "download") void this.prep?.installCapability("engine").catch((e: unknown) => console.error("engine", e));
    else if (hit) this.onOpenBoard?.(hit.board);
  }

  /** A click on the body of a node that shows tiles hands the pointer to its map. */
  private activateMap(id: string, at: Point) {
    const a = this.anim.get(id);
    const maps = this.basemaps;
    const box = maps?.boxOf(id);
    if (!a || !maps || !box || at.y - a.y.p < box.y) return;
    maps.activate(id);
  }

  private onUp() {
    const g = this.gesture;
    this.gesture = { kind: "none" };
    this.down = null;
    this.canvas.style.cursor = this.space ? "grab" : "default";
    switch (g.kind) {
      case "pan":
        // A flick keeps gliding; a pan that stopped before release does not.
        if (this.reduced || performance.now() - g.t > 70) this.vel = { x: 0, y: 0 };
        break;
      case "move":
        this.endMove(g);
        break;
      case "resize": {
        const r = g.rect;
        const s = g.start;
        if (r.x !== s.x || r.y !== s.y || r.w !== s.w || r.h !== s.h) {
          this.store.edit((d) => {
            const n = d.nodes[g.id];
            if (!n) return;
            n.x = Math.round(r.x);
            n.y = Math.round(r.y);
            n.w = Math.round(r.w);
            n.h = Math.round(r.h);
          });
        }
        break;
      }
      case "connect":
        if (g.target) {
          const target = g.target;
          let id = "";
          this.store.edit((d) => {
            if (edgeBlocked(d.edges, g.from, target)) return;
            id = newId("e");
            d.edges[id] = { id, from: g.from, to: target };
            keepOneSource(d, id);
            adoptLayer(d, id);
            this.fitViews(d, [g.from, target]);
          });
          if (id) this.selectOnly([], [id]);
        }
        this.hovered = null;
        break;
    }
    this.invalidate();
  }

  private onKey(e: KeyboardEvent) {
    if (isField(e.target) || this.editingId) return;
    if (e.target instanceof Node && this.overlay?.contains(e.target)) return;
    this.lastInput = now();
    const mod = e.metaKey || e.ctrlKey;
    const key = e.key.toLowerCase();
    const action = keyAction({ key, code: e.code, mod });
    if (action && !this.can(action)) return;
    if (e.code === "Space") {
      if (e.target instanceof HTMLButtonElement) return;
      e.preventDefault();
      if (!this.space) {
        this.space = true;
        if (this.gesture.kind === "none") this.canvas.style.cursor = "grab";
      }
      return;
    }
    if (key === "backspace" || key === "delete") {
      e.preventDefault();
      this.deleteSelected();
    } else if (key === "f" && mod && !e.shiftKey) {
      const one = this.single() ?? undefined;
      if (isLive(one) && one.view.kind === "map" && this.onMapSearch) {
        e.preventDefault();
        if (this.cam.k < READABLE_K) this.focusNode(one.id, true);
        this.onMapSearch(one.id);
      }
    } else if ((key === "contextmenu" || (key === "f10" && e.shiftKey)) && !this.selected.size && this.can("add")) {
      e.preventDefault();
      const r = this.canvas.getBoundingClientRect();
      const p = this.local({ clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 });
      this.onBoardMenu?.(this.toWorld(p.x, p.y), r.left + r.width / 2, r.top + r.height / 2);
    } else if (key === "escape") {
      this.selectOnly([]);
      this.invalidate();
    } else if (key === "enter" && !(e.target instanceof HTMLButtonElement) && this.single()) {
      e.preventDefault();
      const one = this.single()!;
      if (isFoldable(one)) this.toggleQuery(one.id);
      else if (isLive(one)) {
        if (this.can("editView")) this.onNodeOpen?.(one.id);
      } else if (this.can("editText")) this.startEdit(one.id);
    } else if (mod && key === "a") {
      e.preventDefault();
      this.selectOnly(this.shownNodes().map((n) => n.id));
      this.invalidate();
    } else if (mod && key === "c") {
      if (!this.selected.size) return;
      e.preventDefault();
      clipboard = copySelection(this.store.get(), this.selected);
      pasteCount = 0;
    } else if (mod && key === "v") {
      if (!clipboard?.nodes.length) return;
      e.preventDefault();
      pasteCount++;
      this.insertClip(clipboard, PASTE_STEP * pasteCount);
    } else if (mod && key === "d") {
      e.preventDefault();
      if (this.selected.size) this.insertClip(copySelection(this.store.get(), this.selected), PASTE_STEP);
    } else if (key.startsWith("arrow") && this.selected.size) {
      e.preventDefault();
      const step = e.shiftKey ? NUDGE_BIG : NUDGE;
      const dx = key === "arrowleft" ? -step : key === "arrowright" ? step : 0;
      const dy = key === "arrowup" ? -step : key === "arrowdown" ? step : 0;
      const ids = [...this.selected];
      this.store.edit((d) => {
        for (const id of ids) {
          const n = d.nodes[id];
          if (n) {
            n.x += dx;
            n.y += dy;
          }
        }
      });
    }
  }

  /** Views among `ids` whose columns do not match the rows of their query get columns from those rows. */
  private fitViews(d: BoardDoc, ids: string[]) {
    for (const id of ids) {
      const n = d.nodes[id];
      if (!isLive(n)) continue;
      const reading = this.feeds.state(d, id, this.live)?.reading;
      const fitted = reading ? fitView(n.view, reading) : null;
      if (fitted) n.view = fitted;
    }
  }

  private insertClip(clip: Clip, offset: number) {
    let added: Clip = { nodes: [], edges: [], queries: {} };
    this.store.edit((d) => {
      added = instantiate(clip, offset, offset, topZ(d), d);
      Object.assign(d.queries, added.queries);
      for (const n of added.nodes) d.nodes[n.id] = n;
      for (const e of added.edges) d.edges[e.id] = e;
    });
    this.selectOnly(added.nodes.map((n) => n.id));
    this.invalidate();
  }

  private createEditor(): HTMLDivElement {
    const host = document.createElement("div");
    host.className = "note-editor";
    host.style.display = "none";
    this.canvas.parentElement?.appendChild(host);
    return host;
  }

  private startEdit(id: string) {
    const n = this.store.get().nodes[id];
    if (!n) return;
    this.editingId = id;
    this.selectOnly([id]);
    this.hovered = null;
    this.editor.style.display = "block";
    this.styleEditor(n);
    this.placeEditor();
    this.onNoteEdit?.({ id, host: this.editor, text: typeof n.spec.text === "string" ? n.spec.text : "" });
    this.invalidate();
  }

  private styleEditor(n: BoardNode) {
    const vars = cssVars(noteStyle(n.spec), document.documentElement.dataset.theme === "night");
    for (const [k, v] of Object.entries(vars)) this.editor.style.setProperty(k, v);
  }

  /** The note being edited, if any. */
  editingNote(): string | null {
    return this.editingId;
  }

  /** Ends the note edit and keeps its text. */
  endEdit() {
    this.commitEdit();
  }

  private cancelEdit() {
    this.editingId = null;
    this.editor.style.display = "none";
  }

  private commitEdit() {
    const id = this.editingId;
    if (!id) return;
    const value = this.noteDraft?.() ?? null;
    this.cancelEdit();
    this.onNoteEdit?.(null);
    const n = this.store.get().nodes[id];
    if (n && value !== null && n.spec.text !== value) {
      this.store.edit((d) => {
        const node = d.nodes[id];
        if (node) node.spec.text = value;
      });
    }
    this.invalidate();
  }

  private placeEditor() {
    const id = this.editingId;
    const a = id ? this.anim.get(id) : null;
    const n = id ? this.store.get().nodes[id] : null;
    if (!a || !n) return;
    const { cam } = this;
    const s = this.editor.style;
    s.width = `${n.w}px`;
    s.height = `${n.h}px`;
    s.transform = `translate(${cam.x + a.x.p * cam.k}px, ${cam.y + a.y.p * cam.k}px) scale(${cam.k})`;
    s.setProperty("--k", String(cam.k));
    if (s.getPropertyValue("--note-for") !== `${n.id}:${n.spec.background}:${n.spec.font}:${n.spec.size}:${n.spec.align}`) {
      s.setProperty("--note-for", `${n.id}:${n.spec.background}:${n.spec.font}:${n.spec.size}:${n.spec.align}`);
      this.styleEditor(n);
    }
  }

  /** The frame of a live node in near view with the pointer over it, or null. */
  private liveFrame(id: string) {
    const n = this.store.get().nodes[id];
    const e = n ? this.entries.get(n.id) : undefined;
    const a = n ? this.anim.get(n.id) : undefined;
    if (!n || !e?.kind || !e.spec || !e.reading || !a || !this.pointer || e.level !== "near") return null;
    const k = this.cam.k;
    const g = layoutScale(e.level, k);
    const at = { x: this.pointer.x - a.x.p, y: this.pointer.y - a.y.p };
    const frame = frameOf({ w: n.w, h: n.h, px: 1 / k, k, level: e.level, t: now(), dt: 0, reduced: this.reduced, hover: at, edit: this.can("attach") }, g);
    return { n, e: e as Required<Pick<LiveEntry, "kind" | "spec">> & LiveEntry, p: frame.hover!, frame, g };
  }

  /** Scrolls the hovered live node's content when its kind scrolls; false when the board should move instead. */
  /**
   * A vertical trackpad scroll over a node scrolls it unless the board was just panning;
   * a mouse wheel zooms the board unless the hovered node is selected.
   */
  private scrollsNode(e: WheelEvent, trackpad: boolean): boolean {
    if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return false;
    if (trackpad) return now() - this.panWheelAt > 0.25;
    return !!this.hovered && this.selected.has(this.hovered);
  }

  private scrollLive(dy: number): boolean {
    const lf = this.hovered ? this.liveFrame(this.hovered) : null;
    if (!lf?.e.kind.scroll || this.gesture.kind !== "none") return false;
    if (!lf.e.kind.scroll(lf.e.model, lf.e.spec, lf.frame, dy / this.cam.k / lf.g)) return false;
    this.lastInput = now();
    this.invalidate();
    return true;
  }

  /** Hands a click to the live node's kind; true when the kind used it. */
  private clickLive(id: string): boolean {
    const lf = this.liveFrame(id);
    if (!lf) return false;
    const r = lf.e.kind.click?.(lf.e.model, lf.e.spec, lf.frame, lf.p) ?? false;
    this.invalidate();
    if (typeof r === "object" && (r.kind === "reframe" || (r.kind === "detail" && r.frame))) this.basemaps?.refit(id);
    if (r && r !== true && r.kind !== "reframe") this.onNodeAction?.(id, r, this.downClient.x, this.downClient.y);
    return r !== false;
  }

  /** A click on an activated map, which takes the events the canvas would get. */
  clickAt(client: { x: number; y: number }) {
    this.hoverAt(client);
    this.downClient = { ...client };
    if (this.hovered) this.clickLive(this.hovered);
  }

  /** Runs `fn` after each drawn frame, for DOM that follows the board; returns the unsubscribe. */
  onFrame(fn: () => void): () => void {
    this.frameListeners.add(fn);
    return () => this.frameListeners.delete(fn);
  }

  /** Selects mark `key` of live node `id`, or clears its selection. */
  selectMark(id: string, key: string | null) {
    const e = this.entries.get(id);
    if (e?.kind?.select && e.spec && e.model) e.kind.select(e.model, e.spec, key);
    this.invalidate();
  }

  /** The detail card of mark `key` of live node `id`, from the model drawn last. */
  markDetail(id: string, key: string, now = Date.now()): DetailCard | null {
    const e = this.entries.get(id);
    if (!e?.kind?.detail || !e.spec || !e.model) return null;
    return e.kind.detail(e.model, e.spec, key, { edit: this.can("attach"), now });
  }

  /** Where mark `key` of live node `id` was drawn, in CSS pixels relative to the canvas; null off screen or not drawn. */
  anchorOf(id: string, key: string): Point | null {
    const e = this.entries.get(id);
    const a = this.anim.get(id);
    const p = e?.kind?.anchor && e.model ? e.kind.anchor(e.model, key) : null;
    if (!p || !a || !e?.level || e.level === "tile") return null;
    const g = layoutScale(e.level, this.cam.k);
    const { cam } = this;
    const x = cam.x + (a.x.p + p.x * g) * cam.k;
    const y = cam.y + (a.y.p + p.y * g) * cam.k;
    const r = this.screenRect(id)!;
    if (x < r.x || y < r.y || x > r.x + r.w || y > r.y + r.h) return null;
    return { x, y };
  }

  /** Redraws when the pointer moves onto another point of a hovered live node. */
  private trackLiveHover() {
    const lf = this.hovered ? this.liveFrame(this.hovered) : null;
    let key: string | null = null;
    if (lf) {
      const { n, e, p, frame } = lf;
      const hit = e.kind.hit(e.model, e.spec, frame, p);
      key = hit === null ? null : `${n.id}:${hit}`;
      if (hit !== null) this.canvas.style.cursor = "crosshair";
    }
    if (key !== this.hitKey) {
      this.hitKey = key;
      this.invalidate();
    }
  }

  /** Screen rectangle of a node as drawn now, in CSS pixels relative to the canvas. */
  screenRect(id: string): Rect | null {
    const a = this.anim.get(id);
    if (!a) return null;
    const { cam } = this;
    return { x: cam.x + a.x.p * cam.k, y: cam.y + a.y.p * cam.k, w: a.w.p * cam.k, h: a.h.p * cam.k };
  }

  /** Each overlay element covers its node, scaled with the board; hidden when too small to use or off screen. */
  private placeOverlays() {
    if (!this.overlay) return;
    const nodes = this.store.get().nodes;
    const reframing = new Set<string>();
    for (const b of this.overlay.querySelectorAll<HTMLElement>(":scope > .map-reframe > .map-reframe-button:not([hidden])")) reframing.add(b.parentElement!.dataset.node!);
    for (const el of this.overlay.querySelectorAll<HTMLElement>(":scope > [data-node]")) {
      el.toggleAttribute("data-reframe", reframing.has(el.dataset.node!));
      const r = this.screenRect(el.dataset.node!);
      const n = nodes[el.dataset.node!];
      const minK = Number(el.dataset.minK ?? READABLE_K);
      const near = el.dataset.near === undefined || this.entries.get(el.dataset.node!)?.level === "near";
      const onScreen = !!r && !!n && near && this.cam.k >= minK && r.x + r.w > 0 && r.y + r.h > 0 && r.x < this.w && r.y < this.h;
      const shown = onScreen && !this.hidden(n) && !this.coveredBy(n, r, nodes);
      el.style.visibility = shown ? "visible" : "hidden";
      if (!r || !n || !shown) continue;
      el.style.width = `${n.w}px`;
      el.style.height = `${n.h}px`;
      el.style.transform = `translate(${r.x}px, ${r.y}px) scale(${r.w / n.w})`;
      el.style.setProperty("--k", String(r.w / n.w));
    }
  }

  /** Whether a node drawn above `n` overlaps it: DOM controls cannot go under a card drawn on the canvas. */
  private coveredBy(n: BoardNode, r: { x: number; y: number; w: number; h: number }, nodes: Record<string, BoardNode>): boolean {
    for (const m of Object.values(nodes)) {
      if (m.z <= n.z || this.hidden(m)) continue;
      const o = this.screenRect(m.id);
      if (o && o.x < r.x + r.w && o.x + o.w > r.x && o.y < r.y + r.h && o.y + o.h > r.y) return true;
    }
    return false;
  }

  /** Repositions the overlay elements after React changed them. */
  refreshOverlays() {
    this.placeOverlays();
  }

  /** Draws the board again, for state the view does not observe. */
  redraw() {
    this.invalidate();
  }

  private invalidate() {
    if (!this.raf) this.raf = requestAnimationFrame((ts) => this.tick(ts));
  }

  private tick(ts: number) {
    this.raf = 0;
    this.ticking = true;
    try {
      this.frameStep(ts);
    } finally {
      this.ticking = false;
    }
  }

  private frameStep(ts: number) {
    const dt = Math.min(0.05, this.lastTick ? (ts - this.lastTick) / 1000 : 0.016);
    this.lastTick = ts;
    this.frameDt = dt;
    this.liveBusy = false;
    this.frames++;
    const why: string[] = [];
    const note = (on: boolean, name: string) => {
      if (on) why.push(name);
      return on;
    };
    const t = now();
    let busy = note(this.stepCamera(dt, t), "camera");
    busy = note(this.stepNodes(dt, t), "nodes") || busy;
    busy = note(this.agents.step(dt, t), "agents") || busy;
    this.followAgent();
    busy = note(this.stepDrops(t), "drops") || busy;
    const t0 = performance.now();
    this.liveWhy = why;
    this.clockWanted = false;
    this.draw(t);
    if (this.editingId) this.placeEditor();
    this.placeOverlays();
    for (const fn of this.frameListeners) fn();
    this.basemaps?.commit({ k: this.cam.k, rectOf: (id) => this.screenRect(id), hovered: this.hovered, reduced: this.reduced }, t);
    busy = this.liveBusy || note(this.flowNeed === "burst", "flow") || busy;
    this.busyWhy = why;
    this.rest?.frame(busy, why, t);
    this.renderMs.push(performance.now() - t0);
    if (this.renderMs.length > 300) this.renderMs.shift();
    if (busy) this.invalidate();
    else {
      this.lastTick = 0;
      if (this.agents.slow && !this.trailTimer) this.trailTimer = window.setTimeout(this.trailFrame, TRAIL_FRAME_MS);
      this.scheduleIdle(t);
      if (this.clockWanted && !this.clockTimer) this.clockTimer = window.setTimeout(this.clockFrame, 1000 - (Date.now() % 1000) + 20);
    }
  }

  private readonly clockFrame = () => {
    this.clockTimer = 0;
    this.invalidate();
  };

  private scheduleIdle(t: number) {
    if (this.flowNeed !== "idle" || this.flowTimer) return;
    const ms = this.idleFlow.delayMs(t);
    if (ms !== null) this.flowTimer = window.setTimeout(this.idleFrame, ms);
  }

  /** Idle edge flow runs while the window is shown, has focus and someone used it lately. */
  private watchPresence() {
    const opts = { signal: this.abort.signal };
    const wake = () => {
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      const t = now();
      if (this.idleFlow.wake(t)) this.restartIdle();
      else this.scheduleIdle(t);
    };
    const sleep = () => {
      this.idleFlow.sleep();
      this.restartIdle();
    };
    for (const type of ["pointermove", "pointerdown", "wheel", "keydown", "focus"]) window.addEventListener(type, wake, { ...opts, passive: true });
    window.addEventListener("blur", sleep, opts);
    document.addEventListener("visibilitychange", () => (document.visibilityState === "visible" ? wake() : sleep()), opts);
    if (document.hasFocus()) wake();
  }

  private restartIdle() {
    clearTimeout(this.flowTimer);
    this.flowTimer = 0;
    this.invalidate();
  }

  private readonly trailFrame = () => {
    this.trailTimer = 0;
    this.invalidate();
  };

  private readonly idleFrame = () => {
    this.flowTimer = 0;
    this.invalidate();
  };

  private stepCamera(dt: number, t: number): boolean {
    if (this.flight) {
      const { view, done } = flightView(this.flight, t);
      const k = this.w / view[2];
      this.cam = { k, x: this.w / 2 - view[0] * k, y: this.h / 2 - view[1] * k };
      this.onZoom(Math.round(k * 100));
      if (done) this.flight = null;
    }
    const z = this.zoomTarget;
    if (z) {
      const next = approach(this.cam.k, z.k, 18, dt);
      const done = Math.abs(z.k - next) < z.k * 0.001;
      this.setZoom(z.ax, z.ay, done ? z.k : next);
      if (done) this.zoomTarget = null;
    }
    let gliding = false;
    if (this.gesture.kind !== "pan" && (this.vel.x || this.vel.y)) {
      this.cam.x += this.vel.x * dt;
      this.cam.y += this.vel.y * dt;
      gliding = decay(this.vel, dt);
    }
    return !!this.flight || !!this.zoomTarget || gliding;
  }

  private target(n: BoardNode): { rect: Rect; held: boolean } {
    const g = this.gesture;
    if (g.kind === "move" && g.moved && g.start.has(n.id)) {
      const s = g.start.get(n.id)!;
      return { rect: { x: s.x + g.dx, y: s.y + g.dy, w: n.w, h: n.h }, held: true };
    }
    if (g.kind === "resize" && g.id === n.id) return { rect: g.rect, held: true };
    return { rect: this.agents.held(n.id, now()) ?? n, held: false };
  }

  private stepNodes(dt: number, t: number): boolean {
    let busy = false;
    const nodes = this.store.get().nodes;
    const g = this.gesture;
    for (const [id, a] of this.anim) {
      const n = nodes[id];
      if (!n) continue;
      const { rect, held } = this.target(n);
      const springs: [Spring1, number][] = [
        [a.x, rect.x],
        [a.y, rect.y],
        [a.w, rect.w],
        [a.h, rect.h],
      ];
      if (this.reduced) {
        for (const [s, to] of springs) Object.assign(s, { p: to, v: 0 });
      } else if (t >= a.born) {
        const params = held ? DRAG_SPRING : SETTLE_SPRING;
        let rest = true;
        for (const [s, to] of springs) {
          stepSpring(s, to, params, dt);
          if (springAtRest(s, to)) Object.assign(s, { p: to, v: 0 });
          else rest = false;
        }
        if (!rest) busy = true;
      } else busy = true;

      const dragging = held && g.kind === "move";
      const lift = (this.hovered === id && (g.kind === "none" || g.kind === "connect")) || dragging ? 1 : 0;
      const sel = this.selected.has(id) ? 1 : 0;
      const tilt = dragging && !this.reduced ? clamp(a.x.v * 0.00035, -0.07, 0.07) : 0;
      a.hover = this.settle(a.hover, lift, 14, dt);
      a.sel = this.settle(a.sel, sel, 18, dt);
      a.rot = this.settle(a.rot, tilt, 12, dt, 0.0005);
      if (a.hover !== lift || a.sel !== sel || a.rot !== tilt || t - a.born < ENTER_S) busy = true;
    }
    for (const born of this.edgeBorn.values()) if (t - born < ENTER_S) busy = true;
    this.ghosts = this.ghosts.filter((gh) => t - gh.removedAt < EXIT_S);
    return busy || this.ghosts.length > 0;
  }

  private stepDrops(t: number): boolean {
    const nodes = this.store.get().nodes;
    for (const [id, d] of this.drops) {
      const n = nodes[id];
      const a = this.anim.get(id);
      if (!n || !a || t - d.at > DROP_S) {
        this.drops.delete(id);
        continue;
      }
      if (!d.landed && a.y.p >= n.y) {
        d.landed = true;
        this.splashes.push({ x: n.x + n.w / 2, y: n.y + n.h, at: t });
      }
    }
    this.splashes = this.splashes.filter((sp) => t - sp.at < SPLASH_S);
    return this.drops.size > 0 || this.splashes.length > 0;
  }

  private drawSplashes(t: number) {
    const { ctx } = this;
    for (const sp of this.splashes) {
      const p = clamp((t - sp.at) / SPLASH_S, 0, 1);
      const e = easeOutCubic(p);
      for (let i = 0; i < SPLASH_BLOTS; i++) {
        const ang = Math.PI + (i / (SPLASH_BLOTS - 1)) * Math.PI;
        const dist = 10 + 34 * e * (0.7 + 0.3 * ((i * 7) % 3) / 2);
        ctx.globalAlpha = (1 - p) * (i === 3 ? 0.9 : 0.28);
        ctx.fillStyle = i === 3 ? THEME.accent : THEME.brandInk;
        ctx.beginPath();
        ctx.arc(sp.x + Math.cos(ang) * dist, sp.y + 4 + Math.sin(ang) * dist * 0.45, (i === 3 ? 5 : 3.5) * (1 - 0.5 * p), 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
  }

  private settle(from: number, to: number, rate: number, dt: number, eps = 0.002) {
    if (this.reduced) return to;
    const next = approach(from, to, rate, dt);
    return Math.abs(to - next) < eps ? to : next;
  }

  private worldTransform() {
    const { ctx, cam, dpr } = this;
    ctx.setTransform(dpr * cam.k, 0, 0, dpr * cam.k, dpr * cam.x, dpr * cam.y);
  }

  private lifted(): Set<string> {
    const g = this.gesture;
    if (g.kind === "move" && g.moved) return new Set(g.ids);
    if (g.kind === "resize") return new Set([g.id]);
    return new Set();
  }

  private drawGhosts(t: number) {
    for (const gh of this.ghosts) {
      if (this.hidden(gh.node)) continue;
      const out = clamp((t - gh.removedAt) / EXIT_S, 0, 1);
      this.drawAnimated(gh.node, gh.anim, 1 - easeOutCubic(out), 1 - 0.06 * out, false);
    }
  }

  private draw(t: number) {
    const { ctx, cam, dpr, w, h } = this;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = THEME.canvas;
    ctx.fillRect(0, 0, w, h);
    this.drawGrid();

    this.worldTransform();
    this.drawEdges(t);
    this.agents.drawUnder(ctx, t, 1 / cam.k);

    const x0 = -cam.x / cam.k;
    const y0 = -cam.y / cam.k;
    const x1 = x0 + w / cam.k;
    const y1 = y0 + h / cam.k;
    this.visible = 0;
    const shown = new Set<string>();
    const g = this.gesture;
    const lifted = this.lifted();
    const order = this.sorted();
    order.sort((a, b) => Number(lifted.has(a.id)) - Number(lifted.has(b.id)));
    this.drawGhosts(t);
    for (const n of order) {
      const a = this.anim.get(n.id);
      if (!a) continue;
      if (a.x.p > x1 || a.y.p > y1 || a.x.p + a.w.p < x0 || a.y.p + a.h.p < y0) continue;
      this.visible++;
      for (const qid of queryIdsOf(this.store.get(), n)) shown.add(qid);
      const enter = clamp((t - a.born) / ENTER_S, 0, 1);
      if (enter <= 0) continue;
      const scale = 0.92 + 0.08 * easeOutBack(enter);
      this.drawAnimated(n, a, easeOutCubic(enter), scale, lifted.has(n.id) && g.kind === "move");
    }

    this.live?.setVisible(shown);

    this.worldTransform();
    this.drawHandles();
    this.drawPending();
    this.worldTransform();
    this.drawSplashes(t);
    this.agents.drawOver(ctx, t, 1 / cam.k);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.agents.drawCursors(ctx, t);
  }

  private drawAnimated(n: BoardNode, a: Anim, alpha: number, scale: number, dragging: boolean) {
    const { ctx } = this;
    const flat = !!this.basemaps?.holds(n.id);
    const dragLift = dragging ? 0.025 : 0;
    const s = flat ? 1 : scale * (1 + 0.012 * a.hover + dragLift);
    const cw = a.w.p;
    const ch = a.h.p;
    let sx = 1;
    let sy = 1;
    if (this.drops.has(n.id)) {
      // stretch while falling fast, squash while overshooting the landing point
      const stretch = clamp(a.y.v * 0.0004, 0, 0.12);
      const squash = clamp((a.y.p - n.y) * 0.02, 0, 0.14);
      sy = 1 + stretch - squash;
      sx = 1 - stretch * 0.6 + squash;
    }
    this.worldTransform();
    ctx.translate(a.x.p + cw / 2, a.y.p + ch / 2);
    if (a.rot && !flat) ctx.rotate(a.rot);
    ctx.scale(s * sx, s * sy);
    ctx.translate(-cw / 2, -ch / 2);
    ctx.globalAlpha = alpha * this.agents.alpha(n.id, now());
    this.drawNode(n, cw, ch, 1 / (this.cam.k * s), a.hover, a.sel);
    ctx.globalAlpha = 1;
  }

  private drawGrid() {
    const { ctx, cam, w, h } = this;
    let step = 24;
    while (step * cam.k < 16) step *= 2;
    const s = step * cam.k;
    const ox = ((cam.x % s) + s) % s;
    const oy = ((cam.y % s) + s) % s;
    ctx.fillStyle = THEME.dot;
    for (let y = oy; y < h; y += s) {
      for (let x = ox; x < w; x += s) ctx.fillRect(x - 0.75, y - 0.75, 1.5, 1.5);
    }
  }

  private noteLayout(n: BoardNode, text: string, w: number, h: number): Layout {
    const v = this.assets?.version ?? 0;
    const sp = n.spec;
    const key = `${text}\u0000${w}\u0000${h}\u0000${sp.background}${sp.font}${sp.size}${sp.align}\u0000${v}`;
    const cached = this.text.get(n.id);
    if (cached?.key === key) return cached.layout;
    const board = this.store.get().id;
    const layout = layoutFor(text, sp, w, h, canvasMeasure(this.ctx), (name) => this.assets?.size(board, name) ?? null);
    this.text.set(n.id, { key, layout });
    return layout;
  }

  /** The link or task box of a note under world point `p`. */
  private noteHit(id: string, p: Point): { href: string } | { line: number } | null {
    const n = this.store.get().nodes[id];
    const a = this.anim.get(id);
    if (n?.kind !== "note" || !a || id === this.editingId || this.cam.k * METRICS[noteStyle(n.spec).size].px < 5) return null;
    const l = this.text.get(id)?.layout;
    if (!l) return null;
    const x = p.x - a.x.p;
    const y = p.y - a.y.p;
    const inside = (r: Rect) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
    const link = l.links.find(inside);
    if (link) return { href: link.href };
    const check = this.can("editText") ? l.checks.find(inside) : undefined;
    return check ? { line: check.line } : null;
  }

  private clickNote(id: string, p: Point) {
    const hit = this.noteHit(id, p);
    if (!hit) return;
    if ("href" in hit) this.onOpenLink?.(hit.href);
    else
      this.store.edit((d) => {
        const n = d.nodes[id];
        if (n && typeof n.spec.text === "string") n.spec.text = toggleTask(n.spec.text, hit.line);
      });
  }

  /** The card under a node: shadow by lift, border, and the ring while selected. */
  private drawCard(w: number, h: number, px: number, lift: number, sel: number, fill = THEME.card, look: ReturnType<typeof prepCard> | null = null) {
    const { ctx, cam, dpr } = this;
    const z = dpr * Math.min(1.2, cam.k);

    ctx.save();
    if (cam.k > 0.3 && look?.shadow !== false) {
      ctx.shadowColor = `rgba(${THEME.shadowRgb},${Math.min(0.6, (0.06 + 0.08 * lift) * Number(THEME.shadowK))})`;
      ctx.shadowBlur = (10 + 22 * lift) * z;
      ctx.shadowOffsetY = (2 + 10 * lift) * z;
    }
    ctx.beginPath();
    ctx.roundRect(0, 0, w, h, 12);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.restore();

    if (look?.border) {
      ctx.save();
      ctx.lineWidth = Math.max(look.border.w, px);
      ctx.strokeStyle = look.border.color;
      ctx.setLineDash(look.border.dash);
      ctx.stroke();
      ctx.restore();
    } else {
      ctx.lineWidth = px;
      ctx.strokeStyle = `rgba(${THEME.strokeRgb},${0.08 + 0.06 * Math.max(lift, sel)})`;
      ctx.stroke();
    }

    if (sel > 0.01) {
      const gap = 4 * px;
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(-gap, -gap, w + gap * 2, h + gap * 2, 12 + gap);
      ctx.strokeStyle = THEME.accent;
      ctx.globalAlpha *= 0.5 * sel;
      ctx.lineWidth = 1.5 * px;
      ctx.stroke();
      ctx.restore();
    }
  }

  /** The accent ring of a source a dragged file can land on. */
  private drawDropRing(w: number, h: number, px: number) {
    const { ctx } = this;
    const gap = 4 * px;
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(-gap, -gap, w + gap * 2, h + gap * 2, 12 + gap);
    ctx.strokeStyle = THEME.accent;
    ctx.lineWidth = 2 * px;
    ctx.stroke();
    ctx.restore();
  }

  /** The ring of the filter node a hovered legend option writes to. */
  private drawLinkRing(w: number, h: number, px: number) {
    const { ctx } = this;
    const gap = 3 * px;
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(-gap, -gap, w + gap * 2, h + gap * 2, 12 + gap);
    ctx.strokeStyle = edgeInkHover();
    ctx.lineWidth = 2 * px;
    ctx.stroke();
    ctx.restore();
  }

  private drawNode(n: BoardNode, w: number, h: number, px: number, lift: number, sel: number) {
    if (isPrepNode(n)) {
      this.drawPrep(n, w, h, px, lift, sel);
      return;
    }
    const note = n.kind === "note";
    this.drawCard(w, h, px, lift, sel, note ? cardFill(noteStyle(n.spec).background, document.documentElement.dataset.theme === "night", THEME.card) : THEME.card);

    if (isQueryNode(n)) {
      this.drawQuery(n, w, h, px);
      return;
    }
    if (isLive(n)) {
      this.drawLiveNode(n, w, h, px);
      return;
    }
    if (isFilterNode(n)) {
      this.drawFilter(n, w, h, px);
      if (this.linkHot?.node === n.id) this.drawLinkRing(w, h, px);
      return;
    }
    if (n.id !== this.editingId) this.drawNote(n, w, h);
  }

  private drawPrep(n: PrepNode, w: number, h: number, px: number, lift: number, sel: number) {
    const look = this.prepLook(n, w, h, px);
    const card = prepCard(n, look.state);
    this.drawCard(w, h, px, lift, sel, card.fill, card);
    if (drawPrepNode(this.ctx, look)) this.markBusy(n.id);
    if (this.fileDrag && takesFile(look)) this.drawDropRing(w, h, px);
    if (look.state?.status === "running" || (look.engine && look.engine.progress !== null)) this.clockWanted = true;
  }

  private drawQuery(n: QueryNode, w: number, h: number, px: number) {
    const doc = this.store.get();
    const q = doc.queries[n.queryId];
    const state = this.live?.state(n.queryId);
    const look = {
      w, h, px, k: this.cam.k, t: now(), reduced: this.reduced, expanded: isExpanded(n), query: q,
      connection: q ? this.connectionOf(q.connectionId) : undefined, status: shownStatus(state), state, now: Date.now(), stale: this.queryStale(n.id),
    };
    if (drawQueryNode(this.ctx, look)) this.markBusy(n.id);
    if (state?.runningSince || state?.queued) this.clockWanted = true;
  }

  /** What the painter of prep node `n` needs: its state, inputs, connection and the data engine. */
  private prepLook(n: PrepNode, w: number, h: number, px: number): PrepLook {
    const doc = this.store.get();
    const prep = this.prep;
    const state = prep?.nodeState(doc.id, n.id);
    const connection = n.kind === "source" && prepSpecOf(n)?.origin.type === "query" ? this.sourceConnection(doc, n.id) : undefined;
    return {
      w, h, px, k: this.cam.k, t: now(), now: Date.now(), reduced: this.reduced, expanded: isExpanded(n), node: n, state,
      changedAt: prep?.changedAt(doc.id, n.id) ?? -Infinity, inputs: prepInputs(doc).get(n.id)?.length ?? 0, connection, engine: this.engineLook(doc.id),
      readers: n.kind === "table" ? (this.miniatures?.looks(prepName(n), CARD) ?? []) : [],
    };
  }

  private sourceConnection(doc: BoardDoc, id: string): PrepLook["connection"] {
    const up = inputOf(doc, id);
    const q = isQueryNode(up) ? doc.queries[up.queryId] : undefined;
    const c = q ? this.connectionOf(q.connectionId) : null;
    if (c) return { name: c.name, logo: connectionLogo(c.type) };
    return c === undefined ? undefined : null;
  }

  /** The data engine when it is missing on this computer, with its download while it runs. */
  private engineLook(board: string): PrepLook["engine"] {
    const prep = this.prep;
    if (!prep) return undefined;
    const progress = prep.installing("engine");
    if (prep.state(board)?.engine !== "missing" && !progress) return undefined;
    const known = prep.capability("engine");
    if (!known && !this.askedCapabilities) {
      this.askedCapabilities = true;
      prep.capabilities().catch(() => (this.askedCapabilities = false));
    }
    const total = progress?.total || known?.bytes || 0;
    let fraction: number | null = null;
    if (progress) fraction = total ? progress.received / total : 0;
    return { bytes: total, progress: fraction };
  }

  /** Adds a source, step or table at `c`, with `spec` or a default one. */
  addPrep(kind: PrepKind, c = this.center(), spec?: (taken: ReadonlySet<string>) => PrepSpec): string {
    let id = "";
    this.store.edit((d) => {
      const taken = new Set(Object.values(d.nodes).filter(isPrepNode).map(prepName));
      const n = prepNode(kind, spec ? spec(taken) : defaultPrepSpec(kind, taken), c.x, c.y, topZ(d) + 1);
      const spot = this.freeSpot({ x: c.x - n.w / 2, y: c.y - n.h / 2, w: n.w, h: n.h }, d);
      n.x = Math.round(spot.x);
      n.y = Math.round(spot.y);
      id = n.id;
      d.nodes[id] = n;
    });
    this.selectOnly([id]);
    this.invalidate();
    return id;
  }

  private markBusy(id: string) {
    this.liveBusy = true;
    this.liveWhy.push(`node ${id}`);
  }

  /** The legend rows of map `id`: its channels and facets, from the rows before the legend's own conditions. */
  legendOf(id: string): LegendRow[] {
    const e = this.entries.get(id);
    return withPalette(e?.palette ?? paletteOf(), () => legendOf(this.store.get(), id, e, this.feeds, this.live));
  }

  /** Where a legend row writes and the conditions it reads there. */
  legendState(id: string, row: LegendRow): { target: LegendTarget; conditions: readonly Condition[] } {
    const doc = this.store.get();
    const target = legendTarget(doc, id, row.scope);
    if (target.kind === "filter") return { target, conditions: this.feeds.specOf(target.node).conditions };
    return { target, conditions: localConditions(this.feeds, doc.nodes[id], row.scope) };
  }

  /**
   * Chooses the options of a legend row: into the filter node above the map when there is one, otherwise into the
   * map. In edit mode the choice is saved; in view mode it lasts for this session. False when the filter is full.
   */
  setLegend(id: string, row: LegendRow, selected: string[]): boolean {
    const { target, conditions } = this.legendState(id, row);
    const next = withSelection(conditions, row, selected, id);
    if (!next) return false;
    const edit = this.mode === "edit";
    if (target.kind === "filter") {
      const fid = target.node.id;
      const spec: FilterSpec = { ...this.feeds.specOf(target.node), conditions: next };
      if (edit) {
        this.store.edit((d) => {
          const f = d.nodes[fid];
          if (f?.kind === "filter") f.spec = structuredClone(spec) as unknown as Record<string, unknown>;
        });
        this.feeds.reset(fid);
      } else this.feeds.setSession(fid, spec);
      if (!this.reduced && target.edges.length) this.legendPulse = { edges: target.edges, at: now() };
      this.legendWrite = { filter: fid, row, at: now() };
      this.invalidate();
      return true;
    }
    if (!edit) {
      this.feeds.setLocal(id, row.scope, next);
      return true;
    }
    this.store.edit((d) => {
      const node = d.nodes[id];
      if (!isMapNode(node)) return;
      const raw = node.view.spec as Record<string, unknown> & { layers?: { source?: unknown }[] };
      let patch: Record<string, unknown>;
      if (row.scope === null) patch = { filter: next };
      else {
        const layers = raw.layers ?? [];
        const has = layers.some((l) => l?.source === row.scope);
        patch = { layers: has ? layers.map((l) => (l?.source === row.scope ? { ...l, filter: next } : l)) : [...layers, { ...defaultLayer(row.scope), filter: next }] };
      }
      const r = parseSpec("map", { ...raw, ...patch });
      if ("spec" in r) node.view = { kind: "map", spec: r.spec };
    });
    return true;
  }

  /** Whether condition `c` of filter `id` was just written by a map's legend, so its chip shows it arriving. */
  legendArrived(id: string, c: Condition): boolean {
    const w = this.legendWrite;
    return !!w && w.filter === id && now() - w.at < 1.2 && writes(w.row, c);
  }

  /** Whether this session changed the legend of map `id`, or the filter it writes to, from the board's. */
  legendOverridden(id: string): boolean {
    const doc = this.store.get();
    const n = doc.nodes[id];
    if (this.feeds.localOverridden(id, (scope) => savedLegend(n, scope))) return true;
    return this.legendOf(id).some((row) => {
      const t = legendTarget(doc, id, row.scope);
      return t.kind === "filter" && this.feeds.overridden(t.node);
    });
  }

  /** Back to the board's legend and filter conditions of map `id`. */
  resetLegend(id: string) {
    const doc = this.store.get();
    for (const row of this.legendOf(id)) {
      const t = legendTarget(doc, id, row.scope);
      if (t.kind === "filter") this.feeds.reset(t.node.id);
    }
    this.feeds.reset(id);
  }

  /** Highlights the edges and the filter node a legend row writes to while one of its options is hovered; null clears. */
  hoverLegend(id: string, row: LegendRow | null) {
    const t = row ? legendTarget(this.store.get(), id, row.scope) : null;
    const next = t?.kind === "filter" ? { edges: new Set(t.edges.map((e) => e.id)), node: t.node.id } : null;
    if (next?.node === this.linkHot?.node && next?.edges.size === this.linkHot?.edges.size) return;
    this.linkHot = next;
    this.invalidate();
  }

  /** The session's choice for a map layer, else its saved default. */
  layerVisible(mapId: string, source: string): boolean {
    return this.layerSession.get(`${mapId}\u0000${source}`) ?? savedLayerVisible(this.store.get(), mapId, source);
  }

  /** Shows or hides a map layer for this session only; null goes back to the saved default. */
  setLayerVisible(mapId: string, source: string, visible: boolean | null) {
    const key = `${mapId}\u0000${source}`;
    if (visible === null) this.layerSession.delete(key);
    else this.layerSession.set(key, visible);
    this.invalidate();
  }

  /** A map's inputs after the first, each with its rows, state, visibility and query. */
  layerFeeds(id: string): (LayerFeed & { state: QueryState | undefined; query: BoardQuery | undefined })[] {
    return layerFeedsOf(this.store.get(), id, this.feeds, this.live, (m, src) => this.layerVisible(m, src));
  }

  /** What the map model made of each layer: its name, how many items and the column it lacks. */
  layerModel(id: string): { source: string; name: string; items: number; missing: string | null; kind: "points" | "shapes" }[] {
    const model = this.entries.get(id)?.model as { layers?: DataLayer[] } | null | undefined;
    return (model?.layers ?? []).map((l) => ({ source: l.source, name: l.name, items: l.items.length, missing: missingOf(l), kind: l.kind }));
  }

  private drawLiveNode(n: LiveNode, w: number, h: number, px: number) {
    const { ctx, cam } = this;
    const doc = this.store.get();
    const source = sourceOf(doc, n.id);
    const { state, own, fed, dot } = liveInputs(doc, n, this.feeds, this.live, (m, src) => this.layerVisible(m, src));
    const t = now();
    const entry = syncEntry(this.entries.get(n.id), n, own, t, fed, viewPalette(doc, n));
    this.entries.set(n.id, entry);
    const a = this.anim.get(n.id);
    const hover = this.pointer && a && this.hovered === n.id ? { x: this.pointer.x - a.x.p, y: this.pointer.y - a.y.p } : null;
    const level = levelOf(w, h, cam.k, this.thumbing ? undefined : entry.level);
    if (!this.thumbing) entry.level = level;
    const underlay = this.thumbing || !this.basemaps ? undefined : this.basemaps.underlay(n.id, entry, tileBox(level, w, h, cam.k), level !== "tile");
    const o = { w, h, px, k: cam.k, level, t, dt: this.frameDt, reduced: this.reduced, hover, unbound: !source, edit: this.can("attach"), underlay, dot };
    if (drawLive(ctx, entry, state, o)) this.markBusy(n.id);
    if (state?.runningSince || state?.queued) this.clockWanted = true;
  }

  private drawFilter(n: BoardNode, w: number, h: number, px: number) {
    const doc = this.store.get();
    const source = sourceOf(doc, n.id);
    const root = this.live?.state(source?.queryId);
    const look = {
      w, h, px, k: this.cam.k, spec: this.feeds.specOf(n), input: this.feeds.input(doc, n.id, this.live), output: this.feeds.state(doc, n.id, this.live)?.reading,
      root: root?.reading, status: shownStatus(root), unbound: !source, chips: this.thumbing || !this.overlay,
    };
    drawFilterNode(this.ctx, look);
  }

  /** The state a view or filter node shows: its query's, with the rows its filters let through. */
  feedState(id: string): QueryState | undefined {
    return this.feeds.state(this.store.get(), id, this.live);
  }

  /** Rows coming into a view or filter node, before its own conditions. */
  feedInput(id: string) {
    return this.feeds.input(this.store.get(), id, this.live);
  }

  /**
   * Adds a filter node. With a query or filter node `after`, the filter takes its rows and the views it
   * fed directly; otherwise it goes at `c` without an input.
   */
  addFilter(c = this.center(), after: string | null = null, spec: FilterSpec = EMPTY_FILTER): string {
    const doc = this.store.get();
    const up = after ? doc.nodes[after] : undefined;
    const source = isQueryNode(up) || isFilterNode(up) ? up : undefined;
    const size = FILTER_SIZE;
    const at = source ? { x: source.x + source.w + VIEW_GAP, y: source.y + source.h / 2 - size.h / 2 } : { x: c.x - size.w / 2, y: c.y - size.h / 2 };
    const outputs = source ? outputsOf(doc, source.id) : [];
    let id = "";
    this.store.edit((d) => {
      const spot = source ? { ...at, ...size } : this.freeSpot({ ...at, ...size }, d);
      id = newId("n");
      d.nodes[id] = { id, kind: "filter", x: Math.round(spot.x), y: Math.round(spot.y), w: size.w, h: size.h, z: topZ(d) + 1, spec: structuredClone(spec) };
      if (!source) return;
      const shift = size.w + VIEW_GAP;
      for (const o of outputs) {
        for (const [eid, e] of Object.entries(d.edges)) if ((e.from === source.id && e.to === o.id) || (e.to === source.id && e.from === o.id)) delete d.edges[eid];
        const eid = newId("e");
        d.edges[eid] = { id: eid, from: id, to: o.id };
        renameLayerSource(d, o.id, source.id, id);
        const node = d.nodes[o.id];
        if (node && node.x < source.x + source.w + shift + 40) node.x += shift;
      }
      const eid = newId("e");
      d.edges[eid] = { id: eid, from: source.id, to: id };
    });
    this.selectOnly([id]);
    this.flyToNodes([id, ...outputs.map((o) => o.id)]);
    return id;
  }

  /** Units of map node `id` whose key, name or card columns contain `q`. */
  searchMarks(id: string, q: string): SearchHit[] {
    const e = this.entries.get(id);
    if (!e?.kind?.search || !e.spec || !e.model) return [];
    return e.kind.search(e.model, e.spec, q);
  }

  /** Brings unit `key` of map node `id` into view: selects it, frames it close and brings the node on screen. */
  goToMark(id: string, key: string) {
    const r = this.store.get().nodes[id];
    if (!r) return;
    this.basemaps?.refit(id);
    this.selectMark(id, key);
    const shown = this.screenRect(id);
    const off = !shown || shown.x < 0 || shown.y < 0 || shown.x + shown.w > this.w || shown.y + shown.h > this.h;
    if (off || this.entries.get(id)?.level !== "near") this.focusNode(id, true);
  }

  /** A note's text, or grey bars in its place when it is too small to read. */
  private drawNote(n: BoardNode, w: number, h: number) {
    const { ctx, cam } = this;
    const raw = this.agents.typed(n.id, now()) ?? (typeof n.spec.text === "string" ? n.spec.text : "");
    const layout = this.noteLayout(n, raw, w, h);
    const board = this.store.get().id;
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(0, 0, w, h, 12);
    ctx.clip();
    paintNote(ctx, layout, {
      night: document.documentElement.dataset.theme === "night",
      far: cam.k * METRICS[noteStyle(n.spec).size].px < 5,
      image: (name) => this.assets?.image(board, name) ?? null,
    });
    ctx.restore();
  }

  /** The edges, and the query and direction of each one that feeds a view; rebuilt when the board changes. */
  private syncFeeds(): BoardEdge[] {
    const doc = this.store.get();
    if (this.edgeFeeds.doc === doc) return this.edgeFeeds.list;
    const byEdge = new Map<string, Feed>();
    const list = Object.values(doc.edges);
    for (const e of list) {
      const flow = edgeFlow(doc, e.id);
      const q = flow && (isQueryNode(flow.from) ? flow.from : sourceOf(doc, flow.from.id));
      if (!flow || !q) continue;
      byEdge.set(e.id, { queryId: q.queryId, reversed: flow.from.id !== e.from, phase: phaseOf(e.id) });
    }
    this.edgeFeeds = { doc, list, byEdge };
    this.routes.clear();
    return list;
  }

  /** Flow mode per query, rebuilt when the board or the live state changes and once a second for lateness. */
  private syncFlows(t: number) {
    const f = this.flows;
    const doc = this.store.get();
    const version = this.live?.version ?? -1;
    const second = Math.floor(Date.now() / 1000);
    if (f.doc === doc && f.version === version && f.second === second) return;
    f.doc = doc;
    f.version = version;
    f.second = second;
    f.byQuery.clear();
    for (const id of Object.keys(doc.queries)) {
      const state = this.live?.state(id);
      f.byQuery.set(id, flowMode(shownStatus(state), !!doc.queries[id].paused));
      this.flowClock.note(id, state?.readingAt ?? state?.reading?.at, t);
    }
  }

  /** The curve of an edge, computed again only when one of its nodes moved. */
  private routeOf(id: string, a: Anim, b: Anim): Route {
    const c = this.routes.get(id);
    if (c?.ax === a.x.p && c.ay === a.y.p && c.aw === a.w.p && c.ah === a.h.p && c.bx === b.x.p && c.by === b.y.p && c.bw === b.w.p && c.bh === b.h.p) return c.r;
    const r = route(animRect(a), animRect(b));
    this.routes.set(id, { ax: a.x.p, ay: a.y.p, aw: a.w.p, ah: a.h.p, bx: b.x.p, by: b.y.p, bw: b.w.p, bh: b.h.p, r });
    return r;
  }

  private onScreen(r: Route): boolean {
    const k = this.cam.k;
    const x0 = -this.cam.x / k, y0 = -this.cam.y / k;
    const x1 = x0 + this.w / k, y1 = y0 + this.h / k;
    const left = Math.min(r.p0.x, r.c0.x, r.c1.x, r.p1.x), right = Math.max(r.p0.x, r.c0.x, r.c1.x, r.p1.x);
    const top = Math.min(r.p0.y, r.c0.y, r.c1.y, r.p1.y), bottom = Math.max(r.p0.y, r.c0.y, r.c1.y, r.p1.y);
    return right >= x0 && left <= x1 && bottom >= y0 && top <= y1;
  }

  private edgeEnter(e: { id: string }, a: Anim, b: Anim, t: number): number {
    return Math.min(
      clamp((t - (this.edgeBorn.get(e.id) ?? -Infinity)) / ENTER_S, 0, 1),
      clamp((t - a.born) / ENTER_S, 0, 1),
      clamp((t - b.born) / ENTER_S, 0, 1),
    );
  }

  private drawEdges(t: number) {
    const { ctx } = this;
    const px = 1 / this.cam.k;
    const edges = this.syncFeeds();
    this.syncFlows(t);
    const frame = this.flowFrame;
    frame.t = t;
    frame.pass = this.idleFlow.passTime(t);
    frame.px = px;
    frame.reduced = this.reduced;
    frame.night = document.documentElement.dataset.theme === "night";
    const dots = this.cam.k >= FLOW_MIN_K;
    let need: FlowNeed = this.layoutBands(edges, t);
    ctx.lineCap = "round";
    for (const e of edges) {
      if (this.edgeHidden(e)) continue;
      const band = this.bandGeo.get(e.id);
      need = moreUrgent(need, band ? this.drawBand(e, band, t, px) : this.drawEdge(e, t, px, dots));
    }
    ctx.globalAlpha = 1;
    need = moreUrgent(need, this.drawStubs(t, px));
    if (this.legendPulse) {
      if (t - this.legendPulse.at < PULSE_S) need = "burst";
      else this.legendPulse = null;
    }
    this.flowNeed = need;
  }

  /** One edge with its dots; returns what it still needs to animate. */
  private drawEdge(e: BoardEdge, t: number, px: number, dots: boolean): FlowNeed {
    const a = this.anim.get(e.from);
    const b = this.anim.get(e.to);
    if (!a || !b) return "none";
    const enter = this.edgeEnter(e, a, b, t);
    if (enter <= 0) return "none";
    const r = this.routeOf(e.id, a, b);
    if (!this.onScreen(r)) return "none";
    const feed = this.edgeFeeds.byEdge.get(e.id);
    const bursts = feed ? this.flowClock.burstsOf(feed.queryId) : undefined;
    const mode = (feed && this.flows.byQuery.get(feed.queryId)) ?? "still";
    const glow = this.reduced ? highlight(bursts, t) : 0;
    this.ctx.globalAlpha = easeOutCubic(enter) * (mode === "dim" ? 0.55 : 1);
    const shown = this.agents.edge(e.id, t);
    if (shown < 1) {
      if (shown > 0) {
        this.ctx.strokeStyle = THEME.accent;
        this.ctx.fillStyle = THEME.accent;
        this.ctx.lineWidth = 1.5 * px;
        strokePartial(this.ctx, r, shown, 7 * px);
      }
      return "burst";
    }
    this.strokeEdge(e.id, r, mode, glow, px);
    this.drawPulse(e.id, r, t, px);
    let need: FlowNeed = glow > 0 ? "burst" : "none";
    if (feed && dots && enter >= 1) need = moreUrgent(need, drawDots(this.ctx, r, feed.reversed, mode, bursts, feed.phase, this.flowFrame));
    return need;
  }

  /**
   * Where this frame's bands go: every edge between two prep nodes, with its width from the rows of the
   * node it leaves on one scale for the board, eased when it changes, side by side where several meet.
   */
  private layoutBands(edges: BoardEdge[], t: number): FlowNeed {
    const doc = this.store.get();
    const prep = this.prep;
    this.bandGeo.clear();
    this.stubGeo.clear();
    const nodes = Object.values(doc.nodes).filter(isPrepNode);
    if (!nodes.length) return "none";
    const stateOf = (id: string) => prep?.nodeState(doc.id, id);
    const max = maxRows(nodes.map((n) => stateOf(n.id)));
    const ends: (BandEnd & { band: Band; moving: boolean })[] = [];
    const keep = new Set<string>();
    let need: FlowNeed = "none";
    for (const e of edges) {
      const a = this.anim.get(e.from), b = this.anim.get(e.to);
      if (!a || !b || this.edgeHidden(e) || !isPrepNode(doc.nodes[e.from]) || !isPrepNode(doc.nodes[e.to])) continue;
      const band = bandOf(stateOf(e.from), max);
      const { w, moving } = this.widths.at(e.id, band.w, t, this.reduced);
      keep.add(e.id);
      if (moving) need = "burst";
      ends.push({ id: e.id, from: e.from, to: e.to, r: this.routeOf(e.id, a, b), w, band, moving });
    }
    const stacked = stackBands(ends, (id) => {
      const a = this.anim.get(id);
      return a && animRect(a);
    });
    for (const b of ends) this.bandGeo.set(b.id, { r: stacked.get(b.id)!, band: b.band, w: b.w, to: b.to, moving: b.moving });
    const level = prepLevel(this.cam.k);
    for (const n of nodes) {
      const a = this.anim.get(n.id);
      if (!a || level === "tiny" || !isStepNode(n) || isExpanded(n) || this.hidden(n)) continue;
      const stub = stubOf(stateOf(n.id), !!prepSpecOf(n)?.key?.length, max);
      if (!stub) continue;
      const id = `stub:${n.id}`;
      const { w, moving } = this.widths.at(id, stub.w, t, this.reduced);
      keep.add(id);
      if (moving) need = "burst";
      this.stubGeo.set(n.id, { stub: stubAt(animRect(a), w, level === "far"), rows: stub.rows });
    }
    this.widths.prune(keep);
    return need;
  }

  /** One band with its count and, while the node it runs into works, the flow dots. */
  private drawBand(e: BoardEdge, g: BandGeo, t: number, px: number): FlowNeed {
    const a = this.anim.get(e.from);
    const b = this.anim.get(e.to);
    if (!a || !b) return "none";
    const enter = this.edgeEnter(e, a, b, t);
    if (enter <= 0 || !this.onScreen(g.r)) return "none";
    const { ctx } = this;
    ctx.globalAlpha = easeOutCubic(enter);
    const shown = this.agents.edge(e.id, t);
    if (shown < 1) {
      if (shown > 0) {
        ctx.strokeStyle = THEME.accent;
        ctx.fillStyle = THEME.accent;
        ctx.lineWidth = 1.5 * px;
        strokePartial(ctx, g.r, shown, 7 * px);
      }
      return "burst";
    }
    const look = { px, night: this.flowFrame.night, selected: this.selectedEdges.has(e.id), hovered: this.hoveredEdge === e.id || !!this.linkHot?.edges.has(e.id) };
    strokeBand(ctx, g.r, g.band, g.w, look);
    let need: FlowNeed = g.moving ? "burst" : "none";
    const running = this.prep?.nodeState(this.store.get().id, g.to)?.status === "running";
    if (running && enter >= 1 && prepLevel(this.cam.k) !== "tiny" && g.band.rows !== null) need = moreUrgent(need, drawRunDots(ctx, g.r, g.w, phaseOf(e.id), this.flowFrame));
    if (g.band.rows !== null && this.cam.k >= LABEL_K) bandLabel(ctx, g.r, g.band.rows, px);
    ctx.globalAlpha = 1;
    return need;
  }

  /** The stubs of the rows steps left out, with their pills except when zoomed out. */
  private drawStubs(t: number, px: number): FlowNeed {
    for (const [id, s] of this.stubGeo) {
      const a = this.anim.get(id);
      if (!a) continue;
      this.ctx.globalAlpha = easeOutCubic(clamp((t - a.born) / ENTER_S, 0, 1));
      drawStub(this.ctx, s.stub, s.rows, px, false);
    }
    this.ctx.globalAlpha = 1;
    return "none";
  }

  /** The legend pulse on edge `id`: the edges from the map up share PULSE_S, one after another. */
  private drawPulse(id: string, r: Route, t: number, px: number) {
    const p = this.legendPulse;
    const i = p ? p.edges.findIndex((e) => e.id === id) : -1;
    if (!p || i < 0) return;
    const k = ((t - p.at) / PULSE_S) * p.edges.length - i;
    if (k >= 0 && k < 1) pulseDot(this.ctx, r, k, !p.edges[i].up, px, document.documentElement.dataset.theme === "night");
  }

  private strokeEdge(id: string, r: Route, mode: FlowMode, glow: number, px: number) {
    const { ctx } = this;
    const selected = this.selectedEdges.has(id);
    const linked = !!this.linkHot?.edges.has(id);
    let color = edgeInk();
    if (selected || glow > 0) color = THEME.accent;
    else if (this.hoveredEdge === id || linked) color = edgeInkHover();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = (selected || linked ? 2 : 1.5) * px;
    if (mode === "dim") {
      DASH[0] = 4 * px;
      DASH[1] = 4 * px;
      ctx.setLineDash(DASH);
    }
    const alpha = ctx.globalAlpha;
    if (glow > 0 && !selected) ctx.globalAlpha = alpha * (0.35 + 0.65 * glow);
    strokeRoute(ctx, r);
    if (mode === "dim") ctx.setLineDash(NO_DASH);
    arrowHead(ctx, r, 7 * px);
    ctx.globalAlpha = alpha;
  }

  private drawHandles() {
    const { ctx, gesture: g } = this;
    if (g.kind !== "none" && g.kind !== "connect") return;
    const px = 1 / this.cam.k;
    const one = g.kind === "none" ? this.resizable() : null;
    if (one) {
      const a = this.anim.get(one.id);
      const r = a ? animRect(a) : one;
      ctx.lineWidth = px;
      for (const c of CORNERS) {
        const q = cornerPoint(r, c);
        ctx.beginPath();
        ctx.arc(q.x, q.y, 4 * px, 0, Math.PI * 2);
        ctx.fillStyle = THEME.card;
        ctx.fill();
        ctx.strokeStyle = THEME.accent;
        ctx.stroke();
      }
    }
    const port = g.kind === "none" ? this.portNode() : null;
    if (port) {
      const a = this.anim.get(port.id);
      const r = a ? animRect(a) : port;
      const alpha = a ? Math.max(a.hover, a.sel) : 1;
      if (alpha < 0.02) return;
      ctx.globalAlpha = alpha;
      ctx.lineWidth = px;
      for (const s of SIDES) {
        const q = sidePoint(r, s);
        const n = NORMAL[s];
        const on = this.hoveredPort === s && this.hovered === port.id;
        ctx.beginPath();
        ctx.arc(q.x + n.x * PORT_OFFSET * px, q.y + n.y * PORT_OFFSET * px, (on ? 5 : 3.5) * px, 0, Math.PI * 2);
        ctx.fillStyle = on ? THEME.accent : THEME.card;
        ctx.fill();
        ctx.strokeStyle = on ? THEME.accent : edgeInk();
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }
  }

  private drawPending() {
    const { ctx, gesture: g } = this;
    const px = 1 / this.cam.k;
    if (g.kind === "connect") {
      const a = this.anim.get(g.from);
      if (!a) return;
      const nodes = this.store.get().nodes;
      const target = g.target ? this.anim.get(g.target) : null;
      const r = target && nodes[g.target!] ? route(animRect(a), animRect(target)) : routeToPoint(animRect(a), g.side, g.to);
      ctx.strokeStyle = THEME.accent;
      ctx.fillStyle = THEME.accent;
      ctx.lineWidth = 1.5 * px;
      ctx.setLineDash(target ? [] : [5 * px, 5 * px]);
      strokeRoute(this.ctx, r);
      ctx.setLineDash([]);
      if (target) arrowHead(this.ctx, r, 7 * px);
    } else if (g.kind === "marquee" && (g.to.x !== g.origin.x || g.to.y !== g.origin.y)) {
      const r = rectFrom(g.origin, g.to);
      ctx.fillStyle = THEME.accentRing;
      ctx.globalAlpha = 0.25;
      ctx.fillRect(r.x, r.y, r.w, r.h);
      ctx.globalAlpha = 0.7;
      ctx.strokeStyle = THEME.accent;
      ctx.lineWidth = px;
      ctx.strokeRect(r.x, r.y, r.w, r.h);
      ctx.globalAlpha = 1;
    }
  }
}

function scrollsAlong(el: Element, e: WheelEvent): boolean {
  const horizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey;
  return horizontal ? el.scrollWidth > el.clientWidth : el.scrollHeight > el.clientHeight;
}

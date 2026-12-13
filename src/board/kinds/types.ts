import type { DetailField } from "./fields";
import type { z } from "zod";
import type { Reading } from "../../live/data";
import type { LayerFeed } from "./geo/layer";

export type RoleId = "time" | "value" | "series" | "key" | "category" | "source" | "target" | "parent" | "state" | "end" | "lat" | "lon" | "heading" | "name" | "x" | "y" | "facet" | "x2" | "y2" | "open" | "close" | "high" | "low";

export interface RoleDef {
  id: RoleId;
  label: string;
  /** Column type the role takes; "text" accepts any column. */
  type: "time" | "number" | "text";
  required: boolean;
  /** Filled from the columns when a view is created even though it is optional. */
  auto?: boolean;
}

export type Lod = "far" | "near";

/** Extra settings a kind shows in the view dialog, besides roles, label and unit. */
export type OptionDef =
  | { id: string; label: string; type: "boolean" }
  | { id: string; label: string; type: "choice"; choices: { value: string; label: string; icon?: string }[] }
  | { id: string; label: string; type: "number"; min: number; max: number }
  | { id: string; label: string; type: "text"; max: number };

/** What a kind draws into: node-local world units, (0, 0) at the node's top-left. */
export interface Frame {
  w: number;
  h: number;
  /** Area below the header in near view; the whole node in far view. */
  body: { x: number; y: number; w: number; h: number };
  /** One screen pixel in world units. */
  px: number;
  lod: Lod;
  /** Seconds, from performance.now. */
  t: number;
  dt: number;
  reduced: boolean;
  /** Pointer in node-local units while it is over the node in near view. */
  hover: { x: number; y: number } | null;
  /** The board takes edits; actions that change the board or the composer need it. */
  edit?: boolean;
  /** A tiled map the board shows under the body, for kinds that ask for one. */
  underlay?: Underlay;
}

/**
 * `tiles`: the map's box and a projection of longitude and latitude, in node-local units; `follow` is false
 * while the person moved the map, so it does not follow the view's camera; `image` holds the tiles when an export drew them
 * instead of the map under the canvas. `no_token`: tiles were asked for and no token exists.
 */
export type Underlay =
  | { kind: "tiles"; box: { x: number; y: number; w: number; h: number }; project(lonLat: [number, number]): [number, number]; follow?: boolean; image?: CanvasImageSource }
  | { kind: "no_token" };

/** Something a click on a view asks the app to do outside the canvas. */
export type NodeAction =
  | { kind: "open_url"; url: string }
  | { kind: "copy"; text: string }
  | { kind: "attach_row"; column: string; key: string }
  | { kind: "open_connections" }
  | { kind: "menu"; items: { label: string; action: NodeAction | null; hint?: string }[] }
  /** Open the detail card of a mark, or close it with null; `frame` also brings a moved tiled map back to follow the view. */
  | { kind: "detail"; key: string | null; frame?: boolean }
  /** The view changed what it frames: a tiled map the person moved follows it again. */
  | { kind: "reframe" }
  /** A list card of overlapping marks to choose one from. */
  | { kind: "pick"; keys: string[] };

/** One line of a detail card; `color` tints a pill of the value. */
export interface DetailRow {
  label: string;
  value: string;
  /** Full text, such as the absolute time of a relative one. */
  title?: string;
  color?: string;
}

/** A mark that matches a search, with what its result line shows. */
export interface SearchHit {
  key: string;
  title: string;
  state: { label: string; color: string } | null;
  /** The cell that matched when it is not the title, such as "conductor: Ana". */
  match?: string;
  /** The data layer the mark is in, when it is not the view's own rows. */
  layer?: string;
}

/** What a detail card shows of one mark. */
export interface DetailCard {
  key: string;
  title: string;
  state: { label: string; color: string } | null;
  rows: DetailRow[];
  /** The mark is no longer in the reading; the rows are its last ones. */
  gone: boolean;
  actions: { label: string; action: NodeAction | null; hint?: string }[];
  /** Another query of the board to run for this mark with its key as the parameter. */
  lookup: { query: string; parameter: string } | null;
  /** Labels and formats of columns, for the lookup's row too. */
  fields?: readonly DetailField[];
}

/**
 * What the registry knows of a kind before its drawing code loads: enough to
 * list it, validate a spec and size a new node.
 */
export interface KindInfo<S extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  label: string;
  /** Palette group, such as "Series" or "Indicadores". */
  category: string;
  /** One line for the palette. */
  description: string;
  /** SVG path in a 16 x 16 box, for menus. */
  icon: string;
  roles: RoleDef[];
  options?: OptionDef[];
  /** Spec with defaults; unknown fields are refused. */
  schema: z.ZodType<S>;
  /** Upgrades a stored spec of an older shape; returns it unchanged when current. */
  migrate(spec: Record<string, unknown>): Record<string, unknown>;
  /** Default size of a new node. */
  size: { w: number; h: number };
  title(spec: S): string;
}

/**
 * One way to show a query's rows on the board. A kind is a module in this
 * folder plus one line in the registry (index.ts); a heavy kind keeps its
 * KindInfo in `<id>.info.ts` so the registry can load the rest on demand.
 */
export interface LiveKind<S extends Record<string, unknown> = Record<string, unknown>, M = unknown> extends KindInfo<S> {
  /** Rows and a spec to draw the palette preview with; `step` advances the rows so the preview can move. */
  sample(step?: number): { reading: Reading; spec: S };
  /** Builds the drawing model from the next reading, keeping what it can of `prev` so changes animate. */
  update(prev: M | null, next: Reading, spec: S, t: number): M;
  /**
   * The model to keep when the spec changed but the kind did not, so what the person set (camera, selection)
   * stays; null to start over. Without it every spec change starts over.
   */
  carry?(model: M, prev: S, next: S): M | null;
  /** Draws the model; returns true while it is still animating. */
  draw(ctx: CanvasRenderingContext2D, model: M, spec: S, frame: Frame): boolean;
  /** Key of what is under the pointer (a point, a value), or null; the view redraws when it changes. */
  hit(model: M, spec: S, frame: Frame, p: { x: number; y: number }): string | null;
  /** Handles a click on the node in near view; true when the drawing changed, or an action for the app to run. */
  click?(model: M, spec: S, frame: Frame, p: { x: number; y: number }): boolean | NodeAction;
  /** Scrolls the content by `dy` world units in near view; returns false when it cannot scroll that way, so the board pans. */
  scroll?(model: M, spec: S, frame: Frame, dy: number): boolean;
  /** West, south, east and north of what a tiled map under the node should show, or null to leave it. */
  camera?(model: M): [number, number, number, number] | null;
  /** The selected mark and its longitude and latitude, for a tiled map to keep it in view. */
  selected?(model: M): { key: string; at: [number, number] } | null;
  /** One line of text describing what the node shows, for the agent and assistive tech. */
  summary(model: M, spec: S): string;
  /** Marks mark `key` as selected, or clears the selection with null. */
  select?(model: M, spec: S, key: string | null): void;
  /** What the detail card of mark `key` shows; null when the model never had it. `now` is epoch ms. */
  detail?(model: M, spec: S, key: string, o: { edit: boolean; now: number }): DetailCard | null;
  /** Marks whose text contains `q`, ignoring case and accents, best first; at most `max`. */
  search?(model: M, spec: S, q: string, max?: number): SearchHit[];
  /** Where mark `key` was drawn in the last frame, in frame units; null when it was not drawn. */
  anchor?(model: M, key: string): { x: number; y: number } | null;
  /** The rows of the node's other inputs, for kinds that draw them as layers (maps). */
  layers?(model: M, spec: S, feeds: LayerFeed[]): void;
}

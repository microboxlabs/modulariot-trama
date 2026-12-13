// The contract between the app process and the webview for data preparation.
import type { QueryParameter } from "../board/document";
import type { Check, ColumnType, PrepKind, PrepSpec } from "../board/prep";

export type { ColumnType };

export interface RecipeNode {
  id: string;
  kind: PrepKind;
  name: string;
  /** Ids of the prep nodes that feed it, in edge order. */
  inputs: string[];
  /** A query source's `origin` also carries `queryId`. */
  spec: PrepSpec;
}

export interface RecipeQuery {
  connectionId: string;
  text: string;
  parameters: QueryParameter[];
}

export interface Recipe {
  version: 1;
  board: string;
  nodes: RecipeNode[];
  queries: Record<string, RecipeQuery>;
}

export type Quality = "example" | "sample" | "complete";
export type NodeStatus = "waiting_file" | "stale" | "queued" | "running" | "done" | "error" | "needs_review";
export type RunStatus = "running" | "done" | "error" | "cancelled";

export interface PrepError {
  code: string;
  message: string;
}

export interface NodeState {
  status: NodeStatus;
  quality?: Quality;
  rowsIn?: number;
  rowsOut?: number;
  rowsLeftOut?: number;
  duplicates?: number;
  columns?: { name: string; type: ColumnType; complete: number }[];
  checks?: { ok: boolean; failing: number }[];
  at?: string;
  seconds?: number;
  error?: PrepError;
  load?: { id: string; file?: string; sheet?: string; bytes?: number };
}

export interface PrepRun {
  id: string;
  status: RunStatus;
  pass: "sample" | "complete";
  order: string[];
  current?: string;
  startedAt: string;
  finishedAt?: string;
}

export interface PrepState {
  board: string;
  nodes: Record<string, NodeState>;
  run?: PrepRun;
  engine: "ready" | "missing";
}

export interface PrepUpdate {
  project: string;
  board: string;
  state: PrepState;
}

export interface RunOptions {
  nodes?: string[];
  reload?: string[];
  sample?: boolean;
}

/** A dropped or picked file (`token`) or a file inside the project folder (`path`). */
export type FileRef = { token: string } | { path: string };

export interface FileOptions {
  sheet?: string;
  /** 1-based. */
  headerRow?: number;
  delimiter?: string;
  encoding?: string;
}

export interface FileProfile {
  format: string;
  sheets?: string[];
  /** 1-based, as a spreadsheet shows it. */
  headerRow: number;
  encoding?: string;
  delimiter?: string;
  columns: { name: string; type: ColumnType; complete: number; samples: string[] }[];
  rows: number;
  preview: unknown[][];
}

/** `check:<i>`: the rows failing check i of the node. */
export type RowsTab = "result" | "in" | "out" | `check:${number}`;

export interface RowsColumn {
  name: string;
  type: ColumnType;
  /** The engine's own type name. */
  engineType: string;
}

/** Rows in the shape of the query path: one object per row. */
export interface RowsPage {
  columns: RowsColumn[];
  rows: Record<string, unknown>[];
  total: number;
}

export interface ColumnProfile {
  name: string;
  type: ColumnType;
  rows: number;
  /** Share of rows with a value, 0 to 1. */
  complete: number;
  distinct: number;
  min?: string | number | boolean | null;
  max?: string | number | boolean | null;
  top: { value: string; count: number }[];
  /** Seven bins for numbers, dates and datetimes. */
  bins?: { from: string | number; to: string | number; count: number }[];
}

export interface Manifest {
  name: string;
  title?: string;
  description: string;
  board: string;
  node: string;
  columns: { name: string; type: ColumnType; description?: string; complete: number; distinct: number }[];
  rows: number;
  bytes: number;
  quality: Quality;
  recipe: string;
  publishedAt: string;
  checks: (Check & { ok: boolean; failing: number })[];
}

/** The day's runs over the registered projects, as `prep_usage` totals them. */
export interface PrepUsage {
  runs: number;
  seconds: number;
  rowsRead: number;
  bytesRead: number;
  bytesStored: number;
}

export type CapabilityName = "engine" | "python";

export interface Capability {
  name: CapabilityName;
  version: string;
  bytes: number;
  status: "missing" | "installing" | "ready";
}

export interface CapabilityProgress {
  name: CapabilityName;
  received: number;
  total: number;
  phase: "download" | "verify" | "extract" | "done" | "error";
  message?: string;
}

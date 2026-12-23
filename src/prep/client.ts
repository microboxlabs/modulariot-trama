import type { BoardDoc } from "../board/document";
import { deriveRecipe, type PublishedTable, type RecipeProblem } from "./recipe";
import { prepError, type PrepTransport } from "./transport";
import type { Capability, CapabilityName, CapabilityProgress, ColumnProfile, FileOptions, FileProfile, FileRef, Manifest, NodeState, NodeStatus, PrepError, PrepState, PrepUpdate, PrepUsage, Recipe, RowsPage, RowsTab, RunOptions } from "./types";

export const STATE_DEBOUNCE_MS = 300;

/** Two run requests as one: every node either asks for, or all stale nodes when either does. */
function merged(a: RunOptions, b: RunOptions): RunOptions {
  const nodes = a.nodes && b.nodes ? [...new Set([...a.nodes, ...b.nodes])] : undefined;
  const reload = [...new Set([...(a.reload ?? []), ...(b.reload ?? [])])];
  return { ...(nodes ? { nodes } : {}), ...(reload.length ? { reload } : {}), ...(a.sample || b.sample ? { sample: true } : {}) };
}

type PendingLoad = { file: FileRef; name?: string };

/** Holds the prep state of a project's boards and asks it again when the open board's recipe changes. */
export class PrepClient {
  private readonly states = new Map<string, PrepState>();
  private readonly errors = new Map<string, PrepError>();
  private readonly listeners = new Set<() => void>();
  /** Per board and node: the status last seen and when it changed to it, -Infinity when it was the first seen. */
  private readonly seen = new Map<string, { status: NodeStatus; at: number }>();
  private readonly progress = new Map<CapabilityName, CapabilityProgress>();
  private known: Capability[] = [];
  /** Loads and a run asked for while the data engine is missing; they go on once it is installed. */
  private pending: { loads: Map<string, PendingLoad>; run: RunOptions | null } = { loads: new Map(), run: null };
  private readonly finished = new Set<(board: string) => void>();
  private readonly waiting = new Map<CapabilityName, { resolve: () => void; reject: (e: PrepError) => void }[]>();
  private doc: BoardDoc | null = null;
  private derived: { recipe: Recipe; problems: RecipeProblem[] } | null = null;
  private published: PublishedTable[] = [];
  private boards: ReadonlySet<string> | null = null;
  private asked = "";
  private timer: ReturnType<typeof setTimeout> | undefined;
  private off: () => void = () => {};
  private offProgress: () => void = () => {};
  /** Bumped on every change, so a renderer can tell when to rebuild. */
  version = 0;

  private constructor(
    private readonly transport: PrepTransport,
    private readonly project: string,
  ) {}

  static create(transport: PrepTransport, project: string): PrepClient {
    const client = new PrepClient(transport, project);
    void transport.listen((u) => client.apply(u)).then((off) => (client.off = off));
    void transport.listenProgress((p) => client.progressed(p)).then((off) => (client.offProgress = off));
    return client;
  }

  dispose() {
    this.off();
    this.offProgress();
    clearTimeout(this.timer);
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private changed() {
    this.version++;
    this.listeners.forEach((fn) => fn());
  }

  /** The open board. Its state is asked again, debounced, when its recipe changes. */
  setDoc(doc: BoardDoc | null) {
    if (doc === this.doc) return;
    this.doc = doc;
    this.derive();
  }

  /** The ids of the project's boards. A table published by a board not among them is free to publish again. */
  setBoards(ids: readonly string[]) {
    if (this.boards?.size === ids.length && ids.every((id) => this.boards!.has(id))) return;
    this.boards = new Set(ids);
    this.recheck();
  }

  /** Published tables whose board is in the project; all of them until `setBoards`. */
  private claimed(): PublishedTable[] {
    const boards = this.boards;
    return boards ? this.published.filter((t) => boards.has(t.board)) : this.published;
  }

  private recheck() {
    this.derived = this.doc ? deriveRecipe(this.doc, this.claimed()) : null;
    this.changed();
  }

  private derive() {
    this.derived = this.doc ? deriveRecipe(this.doc, this.claimed()) : null;
    const recipe = this.derived?.recipe;
    const text = recipe?.nodes.length ? JSON.stringify(recipe) : "";
    if (text === this.asked) return;
    this.asked = text;
    clearTimeout(this.timer);
    if (recipe && text) this.timer = setTimeout(() => void this.ask(recipe, text), STATE_DEBOUNCE_MS);
    this.changed();
  }

  private async ask(recipe: Recipe, text: string) {
    try {
      const state = await this.transport.state(this.project, recipe);
      if (text !== this.asked) return;
      this.errors.delete(recipe.board);
      this.keep(recipe.board, state);
    } catch (e) {
      if (text !== this.asked) return;
      this.errors.set(recipe.board, prepError(e));
    }
    this.changed();
  }

  private apply(u: PrepUpdate) {
    if (u.project !== this.project) return;
    this.keep(u.board, u.state);
    this.changed();
  }

  private keep(board: string, state: PrepState) {
    const before = this.states.get(board)?.run;
    this.states.set(board, state);
    if (before?.status === "running" && state.run?.id === before.id && state.run.status === "done") this.finished.forEach((fn) => fn(board));
    for (const [id, n] of Object.entries(state.nodes)) {
      const k = `${board}\n${id}`;
      const before = this.seen.get(k);
      if (!before) this.seen.set(k, { status: n.status, at: -Infinity });
      else if (before.status !== n.status) this.seen.set(k, { status: n.status, at: Date.now() });
    }
  }

  /** When the node's status last changed, in ms; -Infinity when it has not changed since it was first seen. */
  changedAt(board: string, node: string): number {
    return this.seen.get(`${board}\n${node}`)?.at ?? -Infinity;
  }

  /** Called with the board when one of its runs ends without error. */
  onRunDone(fn: (board: string) => void): () => void {
    this.finished.add(fn);
    return () => this.finished.delete(fn);
  }

  private progressed(p: CapabilityProgress) {
    this.progress.set(p.name, p);
    if (p.phase === "done" || p.phase === "error") this.settle(p);
    if (p.phase === "done") this.installed(p.name);
    this.changed();
  }

  private settle(p: CapabilityProgress) {
    const list = this.waiting.get(p.name) ?? [];
    this.waiting.delete(p.name);
    for (const w of list) {
      if (p.phase === "done") w.resolve();
      else w.reject({ code: "download", message: p.message ?? `The ${p.name} download failed` });
    }
  }

  private installed(name: CapabilityName) {
    this.known = this.known.map((c) => (c.name === name ? { ...c, status: "ready" } : c));
    if (name !== "engine") return;
    for (const [board, s] of this.states) if (s.engine === "missing") this.states.set(board, { ...s, engine: "ready" });
    void this.resume();
  }

  /** True when the open board's engine is missing and not yet installed. */
  engineMissing(): boolean {
    const board = this.doc?.id;
    return !!board && this.states.get(board)?.engine === "missing";
  }

  private async resume() {
    const { loads, run } = this.pending;
    this.pending = { loads: new Map(), run: null };
    try {
      await this.loadEach([...loads]);
      if (run) await this.run(run);
    } catch (e) {
      const board = this.doc?.id;
      if (board) this.errors.set(board, prepError(e));
      this.changed();
    }
  }

  private async loadEach(loads: [string, PendingLoad][]): Promise<void> {
    const [first, ...rest] = loads;
    if (!first) return;
    await this.loadFile(first[0], first[1].file, first[1].name);
    return this.loadEach(rest);
  }

  /** The download of a capability while it runs; undefined before it starts and after it ends. */
  installing(name: CapabilityName): CapabilityProgress | undefined {
    const p = this.progress.get(name);
    return p && p.phase !== "done" && p.phase !== "error" ? p : undefined;
  }

  /** The capability as the last `capabilities()` call returned it. */
  capability(name: CapabilityName): Capability | undefined {
    return this.known.find((c) => c.name === name);
  }

  /** The open board's recipe; null without a board or prep nodes. */
  recipe(): Recipe | null {
    return this.derived?.recipe.nodes.length ? this.derived.recipe : null;
  }

  /** What the open board's recipe breaks, by node. */
  problems(node?: string): RecipeProblem[] {
    const all = this.derived?.problems ?? [];
    return node === undefined ? all : all.filter((p) => p.node === node);
  }

  state(board: string): PrepState | undefined {
    return this.states.get(board);
  }

  /** A node's state; a source whose load waits for the engine shows as not read yet, with its file. */
  nodeState(board: string, node: string): NodeState | undefined {
    const s = this.states.get(board)?.nodes[node];
    const wait = board === this.doc?.id ? this.pending.loads.get(node) : undefined;
    if (!wait) return s;
    return { ...s, status: "stale", load: { id: "", ...(wait.name ? { file: wait.name } : {}) } };
  }

  /** Why the last state request of `board` failed. */
  error(board: string): PrepError | undefined {
    return this.errors.get(board);
  }

  private open(): Recipe {
    const recipe = this.recipe();
    if (!recipe) throw Object.assign(new Error("The open board has no prep nodes."), { code: "no_recipe" });
    return recipe;
  }

  /** Runs the open board: its stale nodes, or `options.nodes`. Without the data engine the run waits for it: no run id. */
  async run(options: RunOptions = {}): Promise<{ runId: string | null }> {
    const recipe = this.open();
    if (this.engineMissing()) {
      this.pending.run = this.pending.run ? merged(this.pending.run, options) : options;
      this.changed();
      return { runId: null };
    }
    return this.transport.run(this.project, recipe, options);
  }

  /** Whether a run of the open board waits for the data engine. */
  runWaiting(): boolean {
    return !!this.pending.run;
  }

  cancel(board = this.doc?.id): Promise<void> {
    return board ? this.transport.cancel(this.project, board) : Promise.resolve();
  }

  /** Loads `file` into source `node`; `name` is the file's name, shown while the load waits for the data engine. */
  async loadFile(node: string, file: FileRef, name?: string): Promise<PrepState | null> {
    const recipe = this.open();
    if (this.engineMissing()) {
      this.pending.loads.set(node, { file, ...(name ? { name } : {}) });
      this.changed();
      return null;
    }
    try {
      const state = await this.transport.loadFile(this.project, recipe, node, file);
      this.apply({ project: this.project, board: recipe.board, state });
      return state;
    } catch (e) {
      if (prepError(e).code !== "engine_missing") throw e;
      const s = this.states.get(recipe.board);
      if (s) this.states.set(recipe.board, { ...s, engine: "missing" });
      return this.loadFile(node, file, name);
    }
  }

  /** The recipe of any board of the project, checked against the published tables. */
  recipeOf(doc: BoardDoc): { recipe: Recipe; problems: RecipeProblem[] } {
    return deriveRecipe(doc, this.claimed());
  }

  /** For agents, on any board of the project: its state, a run, a load. Their updates come as events. */
  stateOf(recipe: Recipe): Promise<PrepState> {
    return this.transport.state(this.project, recipe);
  }

  runRecipe(recipe: Recipe, options: RunOptions): Promise<{ runId: string | null }> {
    return this.transport.run(this.project, recipe, options);
  }

  loadInto(recipe: Recipe, node: string, file: FileRef): Promise<PrepState> {
    return this.transport.loadFile(this.project, recipe, node, file);
  }

  fileProfile(file: FileRef, options?: FileOptions): Promise<FileProfile> {
    return this.transport.fileProfile(this.project, file, options);
  }

  /** Approves the code with SHA-256 `codeHash` of a Python step that waits for review. */
  approve(board: string, node: string, codeHash: string): Promise<void> {
    return this.transport.approve(this.project, board, node, codeHash);
  }

  rows(board: string, node: string, tab: RowsTab, offset: number, limit: number): Promise<RowsPage> {
    return this.transport.rows(this.project, board, node, tab, offset, limit);
  }

  profile(board: string, node: string): Promise<ColumnProfile[]> {
    return this.transport.profile(this.project, board, node);
  }

  /** The project's published tables; their names also check the open board's table names. */
  async tables(): Promise<Manifest[]> {
    const list = await this.transport.tables(this.project);
    this.published = list.map((t) => ({ name: t.name, board: t.board }));
    this.recheck();
    return list;
  }

  /** The day's run totals over the registered projects. */
  usage(): Promise<PrepUsage> {
    return this.transport.usage();
  }

  async capabilities(): Promise<Capability[]> {
    this.known = await this.transport.capabilities();
    this.changed();
    return this.known;
  }

  /** Resolves once `name` is installed: at once when it is, else after the download it starts or joins. */
  async ensureCapability(name: CapabilityName): Promise<void> {
    if (!this.capability(name)) await this.capabilities();
    if (this.capability(name)?.status === "ready") return;
    const done = new Promise<void>((resolve, reject) => this.waiting.set(name, [...(this.waiting.get(name) ?? []), { resolve, reject }]));
    if (!this.installing(name)) await this.installCapability(name);
    return done;
  }

  installCapability(name: CapabilityName): Promise<void> {
    const total = this.capability(name)?.bytes ?? 0;
    this.progressed({ name, received: 0, total, phase: "download" });
    return this.transport.installCapability(name);
  }
}

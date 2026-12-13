import type { BoardDoc } from "../board/document";
import { deriveRecipe, type PublishedTable, type RecipeProblem } from "./recipe";
import { prepError, type PrepTransport } from "./transport";
import type { Capability, CapabilityName, CapabilityProgress, ColumnProfile, FileRef, Manifest, NodeState, NodeStatus, PrepError, PrepState, PrepUpdate, Recipe, RowsPage, RowsTab, RunOptions } from "./types";

export const STATE_DEBOUNCE_MS = 300;

/** Holds the prep state of a project's boards and asks it again when the open board's recipe changes. */
export class PrepClient {
  private readonly states = new Map<string, PrepState>();
  private readonly errors = new Map<string, PrepError>();
  private readonly listeners = new Set<() => void>();
  /** Per board and node: the status last seen and when it changed to it, -Infinity when it was the first seen. */
  private readonly seen = new Map<string, { status: NodeStatus; at: number }>();
  private readonly progress = new Map<CapabilityName, CapabilityProgress>();
  private known: Capability[] = [];
  private doc: BoardDoc | null = null;
  private derived: { recipe: Recipe; problems: RecipeProblem[] } | null = null;
  private published: PublishedTable[] = [];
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

  private derive() {
    this.derived = this.doc ? deriveRecipe(this.doc, this.published) : null;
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
    this.states.set(board, state);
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

  private progressed(p: CapabilityProgress) {
    this.progress.set(p.name, p);
    if (p.phase === "done") this.known = this.known.map((c) => (c.name === p.name ? { ...c, status: "ready" } : c));
    this.changed();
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

  nodeState(board: string, node: string): NodeState | undefined {
    return this.states.get(board)?.nodes[node];
  }

  /** Why the last state request of `board` failed. */
  error(board: string): PrepError | undefined {
    return this.errors.get(board);
  }

  private open(): Recipe {
    const recipe = this.recipe();
    if (!recipe) throw { code: "no_recipe", message: "The open board has no prep nodes." } satisfies PrepError;
    return recipe;
  }

  /** Runs the open board: its stale nodes, or `options.nodes`. */
  async run(options: RunOptions = {}): Promise<{ runId: string }> {
    return this.transport.run(this.project, this.open(), options);
  }

  cancel(board = this.doc?.id): Promise<void> {
    return board ? this.transport.cancel(this.project, board) : Promise.resolve();
  }

  async loadFile(node: string, file: FileRef): Promise<PrepState> {
    const recipe = this.open();
    const state = await this.transport.loadFile(this.project, recipe, node, file);
    this.apply({ project: this.project, board: recipe.board, state });
    return state;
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
    this.derived = this.doc ? deriveRecipe(this.doc, this.published) : null;
    this.changed();
    return list;
  }

  async capabilities(): Promise<Capability[]> {
    this.known = await this.transport.capabilities();
    this.changed();
    return this.known;
  }

  installCapability(name: CapabilityName): Promise<void> {
    const total = this.capability(name)?.bytes ?? 0;
    this.progressed({ name, received: 0, total, phase: "download" });
    return this.transport.installCapability(name);
  }
}

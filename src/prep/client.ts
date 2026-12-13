import type { BoardDoc } from "../board/document";
import { deriveRecipe, type PublishedTable, type RecipeProblem } from "./recipe";
import { prepError, type PrepTransport } from "./transport";
import type { Capability, CapabilityName, ColumnProfile, FileRef, Manifest, NodeState, PrepError, PrepState, PrepUpdate, Recipe, RowsPage, RowsTab, RunOptions } from "./types";

export const STATE_DEBOUNCE_MS = 300;

/** Holds the prep state of a project's boards and asks it again when the open board's recipe changes. */
export class PrepClient {
  private readonly states = new Map<string, PrepState>();
  private readonly errors = new Map<string, PrepError>();
  private readonly listeners = new Set<() => void>();
  private doc: BoardDoc | null = null;
  private derived: { recipe: Recipe; problems: RecipeProblem[] } | null = null;
  private published: PublishedTable[] = [];
  private asked = "";
  private timer: ReturnType<typeof setTimeout> | undefined;
  private off: () => void = () => {};
  /** Bumped on every change, so a renderer can tell when to rebuild. */
  version = 0;

  private constructor(
    private readonly transport: PrepTransport,
    private readonly project: string,
  ) {}

  static create(transport: PrepTransport, project: string): PrepClient {
    const client = new PrepClient(transport, project);
    void transport.listen((u) => client.apply(u)).then((off) => (client.off = off));
    return client;
  }

  dispose() {
    this.off();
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
      this.states.set(recipe.board, state);
    } catch (e) {
      if (text !== this.asked) return;
      this.errors.set(recipe.board, prepError(e));
    }
    this.changed();
  }

  private apply(u: PrepUpdate) {
    if (u.project !== this.project) return;
    this.states.set(u.board, u.state);
    this.changed();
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

  capabilities(): Promise<Capability[]> {
    return this.transport.capabilities();
  }

  installCapability(name: CapabilityName): Promise<void> {
    return this.transport.installCapability(name);
  }
}

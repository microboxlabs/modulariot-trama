// Recipe packages as the app sees them: the catalog that `recipes_catalog` lists, the boards that
// `recipe_expand` returns, and the entries of the project's recetas.json.

export type ParameterKind = "text" | "number" | "date" | "boolean";
export type ParameterValue = string | number | boolean;

/** The connection type of a file the person drops on the preparation board. */
export const FILE_SYSTEM = "FILE";

export interface RecipeSystem {
  /** Name of the binding, `^[a-z][a-z0-9_]*$`. */
  role: string;
  /** A connection type id, or FILE. */
  type: string;
  label: string;
  /** APIs, objects or models the recipe reads. */
  requires: string[];
  notes?: string;
}

export interface RecipeParameter {
  name: string;
  type: ParameterKind;
  title: string;
  default: ParameterValue | null;
  help?: string;
}

export interface RecipeTable {
  name: string;
  title: string;
  description: string;
}

export interface RecipeControl {
  id: string;
  title: string;
  says: string;
  severity: "aviso" | "critico";
}

/** One recipe of the catalog embedded in the app. */
export interface CatalogRecipe {
  id: string;
  version: string;
  title: string;
  summary: string;
  questions: string[];
  systems: RecipeSystem[];
  parameters: RecipeParameter[];
  tables: RecipeTable[];
  /** Titles of the analysis boards, in order. */
  boards: string[];
  controls: RecipeControl[];
  /** LEEME.md, Markdown. */
  readme: string;
}

/** `ops` are board_patch operations with `ref` names. */
export interface BoardTemplate {
  title: string;
  ops: unknown[];
}

/** The boards of one installation, in the order they are created. */
export interface Expansion {
  prep: BoardTemplate;
  boards: BoardTemplate[];
  controls: BoardTemplate | null;
}

export interface Bindings {
  /** Role -> connection id. FILE roles have none. */
  connections: Record<string, string>;
  parameters: Record<string, ParameterValue>;
}

export interface InstallRequest extends Bindings {
  recipeId: string;
}

/** One entry of recetas.json; `installed` of the install answer is the same object. */
export interface InstalledRecipe {
  recipeId: string;
  version: string;
  bindings: Record<string, string>;
  parameters: Record<string, ParameterValue>;
  prepBoardId: string;
  boardIds: string[];
  controlsBoardId: string | null;
  installedAt: string;
}

export interface InstallResult {
  installed: InstalledRecipe;
  /** Null when the preparation could not start; `prepError` says why. */
  runId: string | null;
  prepError?: { code: string; message: string };
}

/** The embedded catalog, the expansion of a recipe and the project's recetas.json. */
export interface RecipeBackend {
  catalog(): Promise<CatalogRecipe[]>;
  expand(request: InstallRequest): Promise<Expansion>;
  readInstalled(): Promise<InstalledRecipe[]>;
  writeInstalled(entries: InstalledRecipe[]): Promise<void>;
}

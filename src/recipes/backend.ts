// The recipe commands of the app process: recipes_catalog and recipe_expand from the embedded packages,
// recipes_installed_read and recipes_installed_write on recetas.json of the open project.
import { isDesktop } from "../storage/storage";
import { RecipeError } from "./errors";
import { installedValue, parseCatalog, parseExpansion, parseInstalled } from "./parse";
import type { CatalogRecipe, RecipeBackend } from "./types";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A command failure as a coded error: `{code, message}` as an object or as JSON text, or plain text. */
export function commandError(cmd: string, e: unknown): RecipeError {
  let v = e;
  if (typeof e === "string") {
    try {
      v = JSON.parse(e);
    } catch {
      v = e;
    }
  }
  if (isObj(v) && typeof v.code === "string") return new RecipeError(v.code, typeof v.message === "string" ? v.message : v.code);
  const text = typeof v === "string" ? v : messageOf(e);
  if (/not found|unknown command/i.test(text) && text.includes(cmd)) {
    return new RecipeError("unavailable", `This Trama build has no ${cmd} command yet.`);
  }
  return new RecipeError("internal", `${cmd}: ${text}`);
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw commandError(cmd, e);
  }
}

/** recipe_expand's binding problems that the install tool reports as invalid_arguments. */
const ARGUMENT_PROBLEMS = new Set(["unknown_parameter", "bad_parameter", "unknown_role", "file_role"]);

export function desktopRecipes(): RecipeBackend {
  let listed: Promise<CatalogRecipe[]> | null = null;
  const catalog = () => {
    if (!listed) {
      listed = call<unknown>("recipes_catalog").then(parseCatalog);
      listed.catch(() => (listed = null));
    }
    return listed;
  };
  return {
    catalog,
    async expand({ recipeId, connections, parameters }) {
      const title = (await catalog()).find((r) => r.id === recipeId)?.title ?? recipeId;
      const raw = await call<unknown>("recipe_expand", { recipeId, bindings: { connections, parameters } }).catch((e: RecipeError) => {
        throw ARGUMENT_PROBLEMS.has(e.code) ? new RecipeError("invalid_arguments", e.message) : e;
      });
      return parseExpansion(raw, title);
    },
    readInstalled: async () => parseInstalled(await call<unknown>("recipes_installed_read")),
    writeInstalled: (entries) => call<void>("recipes_installed_write", { value: installedValue(entries) }),
  };
}

const empty: RecipeBackend = {
  catalog: async () => [],
  expand: async () => {
    throw new RecipeError("unsupported", "Recipes need the Trama desktop app.");
  },
  readInstalled: async () => [],
  writeInstalled: async () => {
    throw new RecipeError("unsupported", "Recipes need the Trama desktop app.");
  },
};

/** The desktop commands; the browser dev build reads the repo's recetas/ folder and keeps recetas.json in localStorage. */
export function createRecipes(project: string): RecipeBackend {
  if (isDesktop()) return desktopRecipes();
  if (!import.meta.env.DEV) return empty;
  const loaded = import("./simulated").then((m) => m.simulatedRecipes(project));
  return {
    catalog: () => loaded.then((b) => b.catalog()),
    expand: (request) => loaded.then((b) => b.expand(request)),
    readInstalled: () => loaded.then((b) => b.readInstalled()),
    writeInstalled: (entries) => loaded.then((b) => b.writeInstalled(entries)),
  };
}

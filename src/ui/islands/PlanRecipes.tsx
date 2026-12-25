import { useEffect, useId, useMemo, useState } from "react";
import type { Connection } from "../../dashboard/server";
import { EMPTY_PLAN, type Island, type IslandsApi, type PlanDocument, type PlanRecipe, type PlanVersion } from "../../platform/islands";
import type { CatalogRecipe, ParameterValue, RecipeParameter, RecipeSystem } from "../../recipes/types";
import { message } from "../connections/CredentialForm";
import { ParameterField } from "../recipes/RecipesDialog";
import { bound, files, inputOf, parameterValue } from "../recipes/state";
import { atTimes, NEW_SCHEDULE, scheduleForm, scheduleOf, scheduleText, timeZones, type ScheduleForm, type Unit } from "./schedule";
import { otherComputer, typeLabel } from "./text";

interface Choice {
  name: string;
  label: string;
}

/** The names the island can bind to a role: its sealed connections, then its install ones, as the island looks them up. */
export function choices(island: Island, local: readonly Connection[], type: string): Choice[] {
  const named = new Map(local.map((c) => [c.id, c.name]));
  const taken = new Set(island.connections.map((c) => c.name));
  const sealed = island.connections.filter((c) => c.type === type).map((c) => ({ name: c.name, label: named.get(c.name) ?? otherComputer(c.type) }));
  const install = (island.effective?.connections ?? [])
    .filter((c) => c.source === "install" && c.type === type && !taken.has(c.name))
    .map((c) => ({ name: c.name, label: `${c.name} · instalada en la isla` }));
  return [...sealed, ...install];
}

export interface EntryForm {
  connections: Record<string, string>;
  files: Record<string, string>;
  parameters: Record<string, string | boolean>;
  schedule: ScheduleForm;
}

const asInput = (p: RecipeParameter, v: ParameterValue | undefined) => {
  if (v === undefined) return inputOf(p);
  return p.type === "boolean" ? v === true : String(v);
};

export function entryForm(recipe: CatalogRecipe, entry: PlanRecipe | null, options: (s: RecipeSystem) => Choice[]): EntryForm {
  return {
    connections: Object.fromEntries(
      bound(recipe).map((s) => {
        const list = options(s);
        return [s.role, entry?.connections[s.role] ?? (list.length === 1 ? list[0].name : "")];
      }),
    ),
    files: Object.fromEntries(files(recipe).map((s) => [s.role, entry?.files[s.role] ?? ""])),
    parameters: Object.fromEntries(recipe.parameters.map((p) => [p.name, asInput(p, entry?.parameters[p.name])])),
    schedule: entry ? scheduleForm(entry.schedule) : NEW_SCHEDULE,
  };
}

const ABSOLUTE = /^(\/|[A-Za-z]:[\\/])/;

function fileProblem(path: string): string | null {
  if (ABSOLUTE.test(path)) return null;
  return path ? "Escribe la ruta completa, desde la raíz." : "Escribe dónde está el archivo en la isla.";
}

/** The plan entry, or per field what is missing: keys `c:<role>`, `f:<role>`, `p:<name>` and `schedule`. */
export function planEntry(recipe: CatalogRecipe, form: EntryForm): { entry: PlanRecipe } | { problems: Record<string, string> } {
  const problems: Record<string, string> = {};
  const connections: Record<string, string> = {};
  for (const s of bound(recipe)) {
    const name = form.connections[s.role];
    if (name) connections[s.role] = name;
    else problems[`c:${s.role}`] = `Elige una conexión de ${s.label}.`;
  }
  const paths: Record<string, string> = {};
  for (const s of files(recipe)) {
    const path = form.files[s.role]?.trim() ?? "";
    const problem = fileProblem(path);
    if (problem) problems[`f:${s.role}`] = problem;
    else paths[s.role] = path;
  }
  const parameters: Record<string, ParameterValue> = {};
  for (const p of recipe.parameters) {
    const v = parameterValue(p, form.parameters[p.name]);
    if (typeof v === "object") problems[`p:${p.name}`] = v.problem;
    else parameters[p.name] = v;
  }
  const schedule = scheduleOf(form.schedule);
  if ("problem" in schedule) problems.schedule = schedule.problem;
  else if (!Object.keys(problems).length) return { entry: { recipe: recipe.id, connections, parameters, files: paths, schedule: schedule.schedule } };
  return { problems };
}

export interface PlanRecipesProps {
  island: Island;
  api: IslandsApi;
  /** Null while the catalog loads. */
  catalog: CatalogRecipe[] | null;
  /** This computer's connections, to name the sealed ones. */
  local: readonly Connection[];
  onChanged: () => void;
}

type Editing = { recipe: string | null };

/** The recipes of the island's plan: schedule, edit, remove and "Correr ahora". */
export function PlanRecipes({ island, api, catalog, local, onChanged }: Readonly<PlanRecipesProps>) {
  const [plan, setPlan] = useState<PlanVersion | null | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [loads, setLoads] = useState(0);
  const number = island.plan?.number ?? 0;

  useEffect(() => {
    let gone = false;
    api.plan(island.id).then(
      (p) => {
        if (gone) return;
        setPlan(p);
        setLoadError(null);
      },
      (e: unknown) => !gone && setLoadError(message(e)),
    );
    return () => {
      gone = true;
    };
  }, [api, island.id, number, loads]);

  const titleOf = (id: string) => catalog?.find((r) => r.id === id)?.title ?? id;

  /** Applies `change` to the newest version, so requests added meanwhile stay. */
  const save = async (change: (doc: PlanDocument) => PlanDocument): Promise<boolean> => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const latest = await api.plan(island.id);
      await api.savePlan(island.id, change(latest?.document ?? EMPTY_PLAN));
      setLoads((n) => n + 1);
      onChanged();
      return true;
    } catch (e) {
      setError(message(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const runNow = async (recipe: string) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await api.runNow(island.id, recipe);
      setNote(`Se pidió correr «${titleOf(recipe)}».`);
      setLoads((n) => n + 1);
      onChanged();
    } catch (e) {
      setError(message(e));
    }
    setBusy(false);
  };

  const failed = loadError ? (
    <p className="ai-error" role="alert">
      {loadError}{" "}
      <button type="button" className="link" onClick={() => setLoads((n) => n + 1)}>
        Reintentar
      </button>
    </p>
  ) : null;
  if (plan === undefined) return failed ?? <p className="ai-muted">Abriendo el plan…</p>;
  const doc = plan?.document ?? EMPTY_PLAN;
  const inPlan = new Set(doc.recipes.map((r) => r.recipe));
  const known = (id: string) => catalog?.find((r) => r.id === id) ?? null;

  return (
    <>
      {failed}
      {doc.recipes.length ? (
        <ul className="island-list" aria-label="Recetas de la isla">
          {doc.recipes.map((r) => {
            const title = titleOf(r.recipe);
            return (
              <li key={r.recipe} className="island-item">
                <span className="island-item-main">
                  <span className="island-item-name">{title}</span>
                  <span className="app-sub">{scheduleText(r.schedule)}</span>
                </span>
                <span className="island-item-actions">
                  <button type="button" className="secondary small" aria-label={`Correr ${title} ahora`} disabled={busy} onClick={() => void runNow(r.recipe)}>
                    Correr ahora
                  </button>
                  {known(r.recipe) && (
                    <button type="button" className="link" aria-label={`Editar ${title}`} disabled={busy} onClick={() => setEditing({ recipe: r.recipe })}>
                      Editar
                    </button>
                  )}
                  <button
                    type="button"
                    className="link"
                    aria-label={`Quitar ${title}`}
                    disabled={busy}
                    onClick={() => void save((d) => ({ ...d, recipes: d.recipes.filter((x) => x.recipe !== r.recipe) }))}
                  >
                    Quitar
                  </button>
                </span>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="ai-muted">Sin recetas en el plan.</p>
      )}
      {note && <output className="ai-muted">{note}</output>}
      {error && (
        <p className="ai-error" role="alert">
          {error}
        </p>
      )}
      {editing ? (
        <RecipeEditor
          key={editing.recipe ?? ""}
          island={island}
          local={local}
          catalog={catalog ?? []}
          entry={doc.recipes.find((r) => r.recipe === editing.recipe) ?? null}
          inPlan={inPlan}
          busy={busy}
          onSave={async (entry) => {
            const done = await save((d) => {
              const recipes = d.recipes.some((x) => x.recipe === entry.recipe) ? d.recipes.map((x) => (x.recipe === entry.recipe ? entry : x)) : [...d.recipes, entry];
              return { ...d, recipes };
            });
            if (done) setEditing(null);
          }}
          onCancel={() => setEditing(null)}
        />
      ) : (
        <span className="island-actions">
          <button type="button" className="secondary small" disabled={busy || !catalog?.some((r) => !inPlan.has(r.id))} onClick={() => setEditing({ recipe: null })}>
            Agregar receta
          </button>
        </span>
      )}
      <label className="recipe-check island-serve">
        <input
          type="checkbox"
          checked={doc.serveTables}
          disabled={busy}
          onChange={(e) => {
            const on = e.target.checked;
            void save((d) => ({ ...d, serveTables: on }));
          }}
        />
        <span>Las pizarras compartidas pueden consultar las tablas de la isla</span>
      </label>
    </>
  );
}

function RecipeEditor({ island, local, catalog, entry, inPlan, busy, onSave, onCancel }: Readonly<{
  island: Island;
  local: readonly Connection[];
  catalog: CatalogRecipe[];
  /** Null when adding. */
  entry: PlanRecipe | null;
  inPlan: ReadonlySet<string>;
  busy: boolean;
  onSave: (entry: PlanRecipe) => void;
  onCancel: () => void;
}>) {
  const id = useId();
  const [picked, setPicked] = useState(entry?.recipe ?? "");
  const recipe = catalog.find((r) => r.id === picked) ?? null;
  const free = catalog.filter((r) => !inPlan.has(r.id));
  return (
    <section className="island-panel" aria-label={entry && recipe ? `Editar ${recipe.title}` : "Agregar receta"}>
      {entry && recipe ? (
        <h4>{recipe.title}</h4>
      ) : (
        <div className="recipe-field">
          <label className="recipe-label" htmlFor={`${id}-recipe`}>
            Receta
          </label>
          <select id={`${id}-recipe`} className="dialog-input" value={picked} onChange={(e) => setPicked(e.target.value)}>
            <option value="">Elige una receta</option>
            {free.map((r) => (
              <option key={r.id} value={r.id}>
                {r.title}
              </option>
            ))}
          </select>
        </div>
      )}
      {recipe ? (
        <EntryFields key={recipe.id} island={island} local={local} recipe={recipe} entry={entry} busy={busy} onSave={onSave} onCancel={onCancel} />
      ) : (
        <span className="island-actions">
          <button type="button" className="link" onClick={onCancel}>
            Cancelar
          </button>
        </span>
      )}
    </section>
  );
}

function EntryFields({ island, local, recipe, entry, busy, onSave, onCancel }: Readonly<{
  island: Island;
  local: readonly Connection[];
  recipe: CatalogRecipe;
  entry: PlanRecipe | null;
  busy: boolean;
  onSave: (entry: PlanRecipe) => void;
  onCancel: () => void;
}>) {
  const id = useId();
  const options = (s: RecipeSystem) => choices(island, local, s.type);
  const [form, setForm] = useState(() => entryForm(recipe, entry, options));
  const [tried, setTried] = useState(false);
  const built = planEntry(recipe, form);
  const problems = tried && "problems" in built ? built.problems : {};
  const set = <K extends keyof EntryForm>(part: K, value: EntryForm[K]) => setForm((f) => ({ ...f, [part]: value }));
  const roles = bound(recipe);
  const paths = files(recipe);

  return (
    <form
      className="island-entry"
      onSubmit={(e) => {
        e.preventDefault();
        setTried(true);
        if ("entry" in built) onSave(built.entry);
      }}
    >
      {roles.length > 0 && (
        <fieldset className="recipe-group">
          <legend>Conexiones</legend>
          {roles.map((s) => {
            const list = options(s);
            const problem = problems[`c:${s.role}`];
            return (
              <div key={s.role} className="recipe-field">
                <label className="recipe-label" htmlFor={`${id}-c-${s.role}`}>
                  {s.label}
                </label>
                {list.length ? (
                  <select
                    id={`${id}-c-${s.role}`}
                    className="dialog-input"
                    value={form.connections[s.role] ?? ""}
                    aria-invalid={problem ? true : undefined}
                    onChange={(e) => set("connections", { ...form.connections, [s.role]: e.target.value })}
                  >
                    <option value="">Elige una conexión</option>
                    {list.map((c) => (
                      <option key={c.name} value={c.name}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <p className="recipe-hint">La isla no tiene conexiones de {typeLabel(s.type)}. Envíale una en Conexiones.</p>
                )}
                {problem && <p className="recipe-problem">{problem}</p>}
              </div>
            );
          })}
        </fieldset>
      )}
      {paths.length > 0 && (
        <fieldset className="recipe-group">
          <legend>Archivos en la isla</legend>
          {paths.map((s) => {
            const problem = problems[`f:${s.role}`];
            return (
              <div key={s.role} className="recipe-field">
                <label className="recipe-label" htmlFor={`${id}-f-${s.role}`}>
                  {s.label}
                </label>
                <input
                  id={`${id}-f-${s.role}`}
                  className="dialog-input"
                  value={form.files[s.role] ?? ""}
                  placeholder="/datos/entrada/archivo.xlsx"
                  spellCheck={false}
                  aria-invalid={problem ? true : undefined}
                  onChange={(e) => set("files", { ...form.files, [s.role]: e.target.value })}
                />
                {problem && <p className="recipe-problem">{problem}</p>}
              </div>
            );
          })}
        </fieldset>
      )}
      {recipe.parameters.length > 0 && (
        <fieldset className="recipe-group">
          <legend>Parámetros</legend>
          {recipe.parameters.map((p) => (
            <ParameterField
              key={p.name}
              parameter={p}
              value={form.parameters[p.name]}
              problem={problems[`p:${p.name}`]}
              onChange={(v) => set("parameters", { ...form.parameters, [p.name]: v })}
            />
          ))}
        </fieldset>
      )}
      <fieldset className="recipe-group">
        <legend>Cuándo corre</legend>
        <ScheduleEditor value={form.schedule} problem={problems.schedule} onChange={(v) => set("schedule", v)} />
      </fieldset>
      <span className="island-actions">
        <button type="submit" className="primary small" disabled={busy}>
          {busy ? "Guardando…" : "Guardar receta"}
        </button>
        <button type="button" className="link" disabled={busy} onClick={onCancel}>
          Cancelar
        </button>
      </span>
    </form>
  );
}

const MODES: [ScheduleForm["kind"], string][] = [
  ["every", "Cada cierto tiempo"],
  ["at", "A horas fijas"],
  ["none", "Solo a pedido"],
];

const UNITS: [Unit, string][] = [
  ["m", "minutos"],
  ["h", "horas"],
  ["d", "días"],
];

export function ScheduleEditor({ value, problem, onChange }: Readonly<{ value: ScheduleForm; problem?: string; onChange: (value: ScheduleForm) => void }>) {
  const id = useId();
  const zone = value.kind === "at" ? value.timeZone : "";
  const zones = useMemo(() => (zone ? timeZones(zone) : []), [zone]);
  const switchTo = (kind: ScheduleForm["kind"]) => {
    if (kind === value.kind) return;
    if (kind === "every") onChange(NEW_SCHEDULE);
    else if (kind === "at") onChange(atTimes());
    else onChange({ kind: "none" });
  };
  return (
    <div className="recipe-field">
      <div className="segmented island-modes" role="radiogroup" aria-label="Cuándo corre">
        {MODES.map(([kind, label]) => (
          <button key={kind} type="button" role="radio" aria-checked={value.kind === kind} className={value.kind === kind ? "on" : ""} onClick={() => switchTo(kind)}>
            {label}
          </button>
        ))}
      </div>
      {value.kind === "every" && (
        <span className="island-every">
          <label htmlFor={`${id}-n`}>Cada</label>
          <input
            id={`${id}-n`}
            className="dialog-input"
            inputMode="numeric"
            value={value.amount}
            aria-invalid={problem ? true : undefined}
            onChange={(e) => onChange({ ...value, amount: e.target.value })}
          />
          <select className="dialog-input" aria-label="Unidad" value={value.unit} onChange={(e) => onChange({ ...value, unit: e.target.value as Unit })}>
            {UNITS.map(([unit, label]) => (
              <option key={unit} value={unit}>
                {label}
              </option>
            ))}
          </select>
        </span>
      )}
      {value.kind === "at" && (
        <>
          <label className="recipe-label" htmlFor={`${id}-t`}>
            Horas
          </label>
          <input
            id={`${id}-t`}
            className="dialog-input"
            value={value.times}
            placeholder="06:00, 18:00"
            aria-invalid={problem ? true : undefined}
            onChange={(e) => onChange({ ...value, times: e.target.value })}
          />
          <label className="recipe-label" htmlFor={`${id}-z`}>
            Zona horaria
          </label>
          <select id={`${id}-z`} className="dialog-input" value={value.timeZone} onChange={(e) => onChange({ ...value, timeZone: e.target.value })}>
            {zones.map((z) => (
              <option key={z} value={z}>
                {z}
              </option>
            ))}
          </select>
        </>
      )}
      {value.kind === "none" && <p className="recipe-hint">Corre solo cuando alguien pide «Correr ahora».</p>}
      {problem && <p className="recipe-problem">{problem}</p>}
    </div>
  );
}

import { useEffect, useId, useReducer, useRef, type FormEvent, type MutableRefObject, type ReactNode } from "react";
import type { BoardSummary } from "../../board/document";
import { TYPES, type TypeId } from "../../connections/registry";
import { LOGOS } from "../../connections/logos";
import { localServer } from "../../dashboard/server";
import type { Call, Reply } from "../../mcp/agent";
import type { PrepClient } from "../../prep/client";
import { codedError } from "../../recipes/errors";
import { FILE_SYSTEM, type CatalogRecipe, type InstallResult, type RecipeBackend, type RecipeParameter, type RecipeSystem } from "../../recipes/types";
import { ServiceMark } from "../connections/marks";
import { FileIcon } from "../icons";
import { Modal } from "../Modal";
import { NotesBody } from "../ReleaseNotes";
import {
  bound, boardToOpen, candidates, createdBoards, entryBoards, errorText, files, initialState, installRequest, liveEntry, loadErrorText, recipeOf, reduce, runEnded,
  type Action, type ConnectionChoice, type RecipesState,
} from "./state";
import "./recipes.css";

interface Props {
  backend: RecipeBackend;
  /** The agent dispatcher: the dialog installs with the tool agents call. */
  dispatcher: { handle(call: Call): Promise<Reply> };
  prep: PrepClient | null;
  boards: BoardSummary[];
  listConnections?: () => Promise<ConnectionChoice[]>;
  /** The state to start from, and where the dialog keeps it while Conexiones is open. */
  saved: MutableRefObject<RecipesState | null>;
  onOpenBoard: (id: string) => void;
  onNewConnection: (type: string) => void;
  onClose: () => void;
}

export const localConnections = async (): Promise<ConnectionChoice[]> => (await localServer().listConnections()).map(({ id, name, type }) => ({ id, name, type }));

/** A type the Conexiones gallery can create. */
export const canCreate = (type: string): type is TypeId => TYPES.some((t) => t.id === type && t.available && !t.builtin);

const typeLabel = (type: string) => TYPES.find((t) => t.id === type)?.label ?? type;

function SystemChip({ system }: Readonly<{ system: RecipeSystem }>) {
  let mark: ReactNode = null;
  if (system.type === FILE_SYSTEM) mark = <FileIcon />;
  else if (system.type in LOGOS) mark = <ServiceMark type={system.type as TypeId} size={16} />;
  return <span className="recipe-system">{mark}{system.label}</span>;
}

const MAX_CARD_QUESTIONS = 3;

function RecipeCard({ recipe, installed, onOpen }: Readonly<{ recipe: CatalogRecipe; installed: boolean; onOpen: () => void }>) {
  const more = recipe.questions.length - MAX_CARD_QUESTIONS;
  return (
    <li>
      <button type="button" className="recipe-card" onClick={onOpen}>
        <span className="recipe-card-top">
          <span className="recipe-title">{recipe.title}</span>
          {installed && <span className="recipe-badge">Instalada</span>}
        </span>
        <span className="recipe-systems">{recipe.systems.map((s) => <SystemChip key={s.role} system={s} />)}</span>
        <span className="recipe-summary">{recipe.summary}</span>
        <span className="recipe-questions">
          {recipe.questions.slice(0, MAX_CARD_QUESTIONS).map((q) => <span key={q} className="recipe-question">{q}</span>)}
          {more > 0 && <span className="recipe-more">{more === 1 ? "1 pregunta más" : `${more} preguntas más`}</span>}
        </span>
      </button>
    </li>
  );
}

const valueText = (p: RecipeParameter) => {
  if (p.default === null || p.default === "") return "Sin valor inicial";
  if (p.type === "boolean") return p.default ? "Sí" : "No";
  return String(p.default);
};

function Details({ recipe, installedBoards, version, onOpenBoard }: Readonly<{
  recipe: CatalogRecipe;
  installedBoards: BoardSummary[] | null;
  version: string;
  onOpenBoard: (id: string) => void;
}>) {
  return (
    <div className="recipe-detail">
      <p className="recipe-lead">{recipe.summary}</p>
      {installedBoards && (
        <section className="recipe-installed" aria-label="Instalada">
          <p className="recipe-installed-head">Instalada · versión {version}</p>
          <div className="recipe-board-links">
            {installedBoards.map((b) => <button key={b.id} type="button" className="secondary small" onClick={() => onOpenBoard(b.id)}>{b.title}</button>)}
          </div>
        </section>
      )}
      <section>
        <h3>Responde</h3>
        <ul>{recipe.questions.map((q) => <li key={q}>{q}</li>)}</ul>
      </section>
      <section>
        <h3>Sistemas</h3>
        <dl className="recipe-rows">
          {recipe.systems.map((s) => (
            <div key={s.role} className="recipe-row">
              <dt><SystemChip system={s} /></dt>
              <dd>
                {s.type === FILE_SYSTEM ? "Un archivo que sueltas en la pizarra de preparación." : `Una conexión de ${typeLabel(s.type)}.`}
                {s.requires.length > 0 && <span className="recipe-requires">{s.type === FILE_SYSTEM ? "Debe tener: " : "Debe permitir leer: "}{s.requires.join(", ")}.</span>}
                {s.notes && <span className="recipe-requires">{s.notes}</span>}
              </dd>
            </div>
          ))}
        </dl>
      </section>
      {recipe.parameters.length > 0 && (
        <section>
          <h3>Parámetros</h3>
          <dl className="recipe-rows">
            {recipe.parameters.map((p) => (
              <div key={p.name} className="recipe-row">
                <dt>{p.title}</dt>
                <dd>{valueText(p)}{p.help && <span className="recipe-requires">{p.help}</span>}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}
      <section>
        <h3>Crea</h3>
        <dl className="recipe-rows">
          <div className="recipe-row">
            <dt>Pizarras</dt>
            <dd><ul>{createdBoards(recipe).map((t) => <li key={t}>{t}</li>)}</ul></dd>
          </div>
          {recipe.tables.length > 0 && (
            <div className="recipe-row">
              <dt>Tablas</dt>
              <dd>
                <ul>
                  {recipe.tables.map((t) => <li key={t.name}><code>{t.name}</code>{t.title && t.title !== t.name ? ` · ${t.title}` : ""}{t.description && <span className="recipe-requires">{t.description}</span>}</li>)}
                </ul>
              </dd>
            </div>
          )}
        </dl>
      </section>
      {recipe.controls.length > 0 && (
        <section>
          <h3>Controles</h3>
          <dl className="recipe-rows">
            {recipe.controls.map((c) => (
              <div key={c.id} className="recipe-row">
                <dt>{c.title}<span className={`recipe-severity ${c.severity}`}>{c.severity === "critico" ? "Crítico" : "Aviso"}</span></dt>
                <dd>{c.says}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}
      {recipe.readme.trim() && (
        <section>
          <h3>Léeme</h3>
          <NotesBody markdown={recipe.readme} />
        </section>
      )}
    </div>
  );
}

export function ParameterField({ parameter: p, value, problem, onChange }: Readonly<{
  parameter: RecipeParameter;
  value: string | boolean | undefined;
  problem?: string;
  onChange: (value: string | boolean) => void;
}>) {
  const id = useId();
  const help = p.help ? <p className="recipe-hint">{p.help}</p> : null;
  if (p.type === "boolean") {
    return (
      <div className="recipe-field">
        <label className="recipe-check"><input type="checkbox" checked={value === true} onChange={(e) => onChange(e.target.checked)} />{p.title}</label>
        {help}
      </div>
    );
  }
  const type = p.type === "number" || p.type === "date" ? p.type : "text";
  return (
    <div className="recipe-field">
      <label className="recipe-label" htmlFor={id}>{p.title}</label>
      <input id={id} className="dialog-input" type={type} step={p.type === "number" ? "any" : undefined} value={typeof value === "string" ? value : ""}
        aria-invalid={problem ? true : undefined} onChange={(e) => onChange(e.target.value)} />
      {problem ? <p className="recipe-problem">{problem}</p> : help}
    </div>
  );
}

function ConnectionSelect({ id, system, options, value, onPick, onNewConnection }: Readonly<{
  id: string;
  system: RecipeSystem;
  options: ConnectionChoice[];
  value: string;
  onPick: (role: string, id: string) => void;
  onNewConnection: (type: string) => void;
}>) {
  if (!options.length) {
    return (
      <div className="recipe-none">
        <span>No hay conexiones de {typeLabel(system.type)}.</span>
        <button type="button" className="secondary small" onClick={() => onNewConnection(system.type)}>Crear conexión</button>
      </div>
    );
  }
  return (
    <select id={id} className="dialog-input" value={value} onChange={(e) => onPick(system.role, e.target.value)}>
      <option value="">Elige una conexión</option>
      {options.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
    </select>
  );
}

function InstallForm({ recipe, state, formId, onPick, onSet, onNewConnection, onSubmit }: Readonly<{
  recipe: CatalogRecipe;
  state: RecipesState;
  formId: string;
  onPick: (role: string, id: string) => void;
  onSet: (name: string, value: string | boolean) => void;
  onNewConnection: (type: string) => void;
  onSubmit: () => void;
}>) {
  const built = installRequest(recipe, state.form);
  const problems = "problems" in built ? built.problems : {};
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSubmit();
  };
  const systems = bound(recipe);
  const dropped = files(recipe);
  return (
    <form id={formId} className="recipe-form" onSubmit={submit}>
      {systems.length > 0 && (
        <fieldset className="recipe-group">
          <legend>Conexiones</legend>
          {systems.map((s) => {
            const options = candidates(s, state.connections ?? []);
            const id = `${formId}-${s.role}`;
            return (
              <div key={s.role} className="recipe-field">
                <label className="recipe-label" htmlFor={options.length ? id : undefined}>{s.label}</label>
                {state.connections === null ? (
                  <p className="recipe-hint">Buscando conexiones…</p>
                ) : (
                  <ConnectionSelect id={id} system={s} options={options} value={state.form.connections[s.role] ?? ""} onPick={onPick} onNewConnection={onNewConnection} />
                )}
                {s.requires.length > 0 && <p className="recipe-hint">Debe permitir leer: {s.requires.join(", ")}.</p>}
              </div>
            );
          })}
        </fieldset>
      )}
      {dropped.length > 0 && (
        <fieldset className="recipe-group">
          <legend>Archivos</legend>
          {dropped.map((s) => (
            <div key={s.role} className="recipe-field">
              <span className="recipe-label">{s.label}</span>
              <p className="recipe-hint">Después de instalar, suelta el archivo en la pizarra «Preparación · {recipe.title}».</p>
            </div>
          ))}
        </fieldset>
      )}
      {recipe.parameters.length > 0 && (
        <fieldset className="recipe-group">
          <legend>Parámetros</legend>
          {recipe.parameters.map((p) => (
            <ParameterField key={p.name} parameter={p} value={state.form.parameters[p.name]} problem={problems[p.name]} onChange={(v) => onSet(p.name, v)} />
          ))}
        </fieldset>
      )}
    </form>
  );
}

function Progress({ phase }: Readonly<{ phase: "boards" | "prep" }>) {
  const step = (label: string, on: boolean, done: boolean) => (
    <li className={`recipe-step${on ? " on" : ""}${done ? " done" : ""}`}>
      <span className={`dot${on ? " busy" : ""}`} aria-hidden />
      {label}
    </li>
  );
  return (
    <ol className="recipe-steps" aria-live="polite">
      {step("Creando pizarras…", phase === "boards", phase === "prep")}
      {step("Preparando datos…", phase === "prep", false)}
    </ol>
  );
}

type Crumb = { label: string; go?: () => void };

function crumbsOf(recipe: CatalogRecipe | null, view: RecipesState["view"], busy: boolean, dispatch: (action: Action) => void): Crumb[] {
  if (!recipe) return [{ label: "Recetas" }];
  const list = { label: "Recetas", go: busy ? undefined : () => dispatch({ type: "list" }) };
  if (view.kind !== "install") return [list, { label: recipe.title }];
  return [list, { label: recipe.title, go: busy ? undefined : () => dispatch({ type: "back" }) }, { label: "Instalar" }];
}

export function RecipesDialog({ backend, dispatcher, prep, boards, listConnections = localConnections, saved, onOpenBoard, onNewConnection, onClose }: Readonly<Props>) {
  const [state, dispatch] = useReducer(reduce, saved.current ?? initialState);
  const formId = useId();
  const opened = useRef(false);
  useEffect(() => {
    saved.current = state;
  }, [saved, state]);

  useEffect(() => {
    let gone = false;
    Promise.all([backend.catalog(), backend.readInstalled()]).then(
      ([catalog, installed]) => !gone && dispatch({ type: "loaded", catalog, installed }),
      (e: unknown) => !gone && dispatch({ type: "loadFailed", message: loadErrorText(codedError(e)) }),
    );
    listConnections().then((list) => !gone && dispatch({ type: "connections", list }), () => !gone && dispatch({ type: "connections", list: [] }));
    return () => {
      gone = true;
    };
  }, [backend, listConnections]);

  const { phase } = state;
  useEffect(() => {
    if (phase.kind !== "prep") return;
    const { result } = phase;
    const check = () => {
      const s = prep?.state(result.installed.prepBoardId);
      if (opened.current || (prep && !runEnded(result, s))) return;
      opened.current = true;
      onOpenBoard(boardToOpen(result, s));
      onClose();
    };
    check();
    const off = prep?.subscribe(check);
    return () => {
      off?.();
    };
  }, [phase, prep, onOpenBoard, onClose]);

  const recipe = recipeOf(state);
  const ids = new Set(boards.map((b) => b.id));
  const entry = recipe ? liveEntry(recipe.id, state.installed, ids) : null;
  const installedBoards = entry ? entryBoards(entry).flatMap((id) => boards.find((b) => b.id === id) ?? []) : null;
  const busy = phase.kind === "boards" || phase.kind === "prep";

  const openBoard = (id: string) => {
    onOpenBoard(id);
    onClose();
  };
  const install = async () => {
    if (!recipe) return;
    const built = installRequest(recipe, state.form);
    if ("problems" in built || busy) return;
    dispatch({ type: "installing" });
    const reply = await dispatcher.handle({ tool: "recipe_install", args: { ...built.request }, client: "Trama" });
    if ("error" in reply) dispatch({ type: "installFailed", message: errorText(reply.error, recipe) });
    else dispatch({ type: "installed", result: reply.ok as InstallResult });
  };

  const crumbs = crumbsOf(recipe, state.view, busy, dispatch);

  let body: ReactNode;
  let foot: ReactNode = null;
  if (state.loadError) {
    body = <p className="dialog-error" role="alert">{state.loadError}</p>;
  } else if (!state.catalog) {
    body = <p className="recipe-hint">Cargando recetas…</p>;
  } else if (!recipe) {
    body = state.catalog.length ? (
      <ul className="recipes-grid" aria-label="Recetas">
        {state.catalog.map((r) => <RecipeCard key={r.id} recipe={r} installed={!!liveEntry(r.id, state.installed, ids)} onOpen={() => dispatch({ type: "open", id: r.id })} />)}
      </ul>
    ) : (
      <div className="empty-state"><p>Esta versión de Trama no trae recetas.</p></div>
    );
  } else if (state.view.kind === "detail") {
    body = <Details recipe={recipe} installedBoards={installedBoards} version={entry?.version ?? ""} onOpenBoard={openBoard} />;
    foot = (
      <>
        <button key="back" type="button" className="secondary" onClick={() => dispatch({ type: "list" })}>Volver</button>
        {!entry && <button key="form" type="button" className="signin" onClick={() => dispatch({ type: "install" })}>Instalar</button>}
      </>
    );
  } else if (busy) {
    body = <Progress phase={phase.kind} />;
    if (phase.kind === "prep") foot = <button type="button" className="secondary" onClick={() => openBoard(phase.result.installed.prepBoardId)}>Ver la preparación</button>;
  } else {
    const ready = "request" in installRequest(recipe, state.form);
    body = (
      <>
        <InstallForm recipe={recipe} state={state} formId={formId}
          onPick={(role, connectionId) => dispatch({ type: "pick", role, connectionId })}
          onSet={(name, value) => dispatch({ type: "set", name, value })}
          onNewConnection={onNewConnection} onSubmit={() => void install()} />
        {phase.kind === "failed" && <p className="dialog-error" role="alert">{phase.message}</p>}
      </>
    );
    foot = (
      <>
        <button key="back" type="button" className="secondary" onClick={() => dispatch({ type: "back" })}>Volver</button>
        {/* A key apart from the detail's button: React would turn that same element into a submit button mid-click. */}
        <button key="submit" type="submit" form={formId} className="signin" disabled={!ready}>Instalar</button>
      </>
    );
  }

  return (
    <Modal label="Recetas" className="recipes" onClose={onClose}>
      <header className="recipes-head">
        <h2 className="recipes-crumbs">
          {crumbs.map((c, i) => (
            <span key={c.label + i} className="recipes-crumb">
              {i > 0 && <span className="recipes-sep" aria-hidden>›</span>}
              {c.go ? <button type="button" onClick={c.go}>{c.label}</button> : <span className="recipes-here">{c.label}</span>}
            </span>
          ))}
        </h2>
      </header>
      <div className="recipes-body">{body}</div>
      {foot && <footer className="recipes-foot">{foot}</footer>}
    </Modal>
  );
}

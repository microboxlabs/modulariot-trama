import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ago } from "../../connections/format";
import { LOGOS } from "../../connections/logos";
import type { TypeId } from "../../connections/registry";
import { localServer, type Connection } from "../../dashboard/server";
import { IslandError, type Enrollment, type Island, type IslandsApi, type Run } from "../../platform/islands";
import type { Sealer } from "../../platform/seal";
import type { CatalogRecipe } from "../../recipes/types";
import { ShareError, type SharingApi } from "../../sharing/api";
import { message } from "../connections/CredentialForm";
import { ServiceMark } from "../connections/marks";
import type { BoardServerLinks, LinkState } from "./boardServer";
import { EnrollmentPanel } from "./Enrollment";
import { PlanRecipes } from "./PlanRecipes";
import { healthLine, otherComputer, PLACEMENT_LABEL, planLine, runErrorText, runLine, statusLine, tablesLine, typeLabel } from "./text";

export const REFRESH_MS = 10_000;

/** The runner of a removed island that the app could not delete. */
export interface Leftover {
  island: string;
  runnerId: string;
  reason: string;
}

export const leftoverText = (l: Leftover) => `Se quitó «${l.island}», pero no se pudo cerrar su acceso a las pizarras compartidas. ${l.reason}`;

const NO_SHARING = "El servidor de pizarras compartidas no está disponible.";

/** Why a runner was not deleted. The sharing server answers 404 also for a runner of another person. */
export function leftoverReason(e: unknown): string {
  if (e instanceof ShareError && e.status === 404) return "El servidor de pizarras compartidas no lo encuentra en tu cuenta: puede ser de otra persona.";
  return message(e);
}

/** For a request sent again and again: an answer counts unless an answer to a later request already counted, or `reset` came after it was sent. */
export function latestAnswers() {
  let sent = 0;
  let shown = 0;
  let floor = 0;
  return {
    next() {
      const mine = ++sent;
      return () => {
        if (mine <= shown || mine <= floor) return false;
        shown = mine;
        return true;
      };
    },
    reset() {
      floor = sent;
    },
  };
}

/** Types whose connections stay on this computer. */
const NOT_SENT = new Set(["MAPBOX", "MODULARIOT", "PROJECT"]);

export interface IslandPageProps {
  id: string;
  api: IslandsApi;
  platform: string;
  catalog: () => Promise<CatalogRecipe[]>;
  sealer: Sealer;
  /** Null without a ready sharing server. */
  links: BoardServerLinks | null;
  runners: Pick<SharingApi, "deleteRunner"> | null;
  onRemoved: (leftover: Leftover | null) => void;
}

export function IslandPage({ id, api, platform, catalog, sealer, links, runners, onRemoved }: Readonly<IslandPageProps>) {
  const [island, setIsland] = useState<Island | null>(null);
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [local, setLocal] = useState<Connection[]>([]);
  const [localError, setLocalError] = useState<string | null>(null);
  const [recipes, setRecipes] = useState<CatalogRecipe[] | null>(null);
  const [recipesError, setRecipesError] = useState<string | null>(null);
  const [retries, setRetries] = useState(0);
  const retry = () => setRetries((n) => n + 1);

  const [islandAnswers] = useState(latestAnswers);
  const [runAnswers] = useState(latestAnswers);
  const refresh = useCallback(() => {
    const islandFresh = islandAnswers.next();
    const runsFresh = runAnswers.next();
    api.get(id).then(
      (next) => {
        if (!islandFresh()) return;
        setIsland(next);
        setError(null);
        links?.sync([next]);
      },
      (e: unknown) => islandFresh() && setError(message(e)),
    );
    api.runs(id).then(
      (next) => {
        if (!runsFresh()) return;
        setRuns(next);
        setRunsError(null);
      },
      (e: unknown) => runsFresh() && setRunsError(message(e)),
    );
  }, [api, id, links, islandAnswers, runAnswers]);
  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, REFRESH_MS);
    return () => {
      clearInterval(timer);
      islandAnswers.reset();
      runAnswers.reset();
    };
  }, [refresh, islandAnswers, runAnswers]);
  useEffect(() => {
    let gone = false;
    localServer()
      .listConnections()
      .then(
        (list) => {
          if (gone) return;
          setLocal(list);
          setLocalError(null);
        },
        (e: unknown) => !gone && setLocalError(message(e)),
      );
    catalog().then(
      (list) => {
        if (gone) return;
        setRecipes(list);
        setRecipesError(null);
      },
      (e: unknown) => !gone && setRecipesError(message(e)),
    );
    return () => {
      gone = true;
    };
  }, [catalog, retries]);

  const title = useCallback((recipe: string) => recipes?.find((r) => r.id === recipe)?.title ?? recipe, [recipes]);

  if (!island) {
    return error ? (
      <p className="ai-error" role="alert">
        {error}
      </p>
    ) : (
      <p className="ai-muted">Abriendo la isla…</p>
    );
  }
  return (
    <div className="island-page">
      {error && (
        <p className="ai-error" role="alert">
          {error}
        </p>
      )}
      <Overview island={island} api={api} platform={platform} links={links} runners={runners} onRemoved={onRemoved} />
      <section className="island-part" aria-label="Conexiones">
        <h3>Conexiones</h3>
        {localError && <Failed text={`No se pudieron leer las conexiones de este computador: ${localError}`} onRetry={retry} />}
        <IslandConnections island={island} local={local} api={api} sealer={sealer} onChanged={refresh} />
      </section>
      <section className="island-part" aria-label="Recetas">
        <h3>Recetas</h3>
        {recipesError && <Failed text={`No se pudo leer el catálogo de recetas: ${recipesError}`} onRetry={retry} />}
        <PlanRecipes island={island} api={api} catalog={recipes} local={local} onChanged={refresh} />
      </section>
      <section className="island-part" aria-label="Ejecuciones">
        <h3>Ejecuciones</h3>
        <Runs runs={runs} error={runsError} title={title} />
      </section>
    </div>
  );
}

function Failed({ text, onRetry }: Readonly<{ text: string; onRetry: () => void }>) {
  return (
    <p className="ai-error" role="alert">
      {text}{" "}
      <button type="button" className="link" onClick={onRetry}>
        Reintentar
      </button>
    </p>
  );
}

function boardLine(island: Island, link: LinkState | null): string {
  if (link?.status === "working") return "Conectando…";
  if (link?.status === "failed") return `No se pudo conectar: ${link.message}`;
  if (island.status !== "ENROLLED") return "Se conecta cuando la isla se dé de alta";
  if (island.boardServer?.encryptionKeyId !== island.encryptionKeyId) return "Sin conectar";
  if (island.effective?.boardServer === "connected") return "Conectada";
  if (island.effective?.boardServer === "disconnected") return "Desconectada";
  return "Configurada";
}

function Overview({ island, api, platform, links, runners, onRemoved }: Readonly<{
  island: Island;
  api: IslandsApi;
  platform: string;
  links: BoardServerLinks | null;
  runners: IslandPageProps["runners"];
  onRemoved: IslandPageProps["onRemoved"];
}>) {
  const [step, setStep] = useState<"idle" | "confirm" | "removing">("idle");
  const [busy, setBusy] = useState<"restart" | "enroll" | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (step === "confirm") confirmButton.current?.focus();
  }, [step]);
  const link = links?.stateOf(island) ?? null;
  const health = healthLine(island);

  const act = async (what: "restart" | "enroll") => {
    setBusy(what);
    setError(null);
    setNote(null);
    try {
      if (what === "enroll") setEnrollment(await api.enroll(island.id));
      else {
        await api.restart(island.id);
        setNote("La isla se está reiniciando.");
      }
    } catch (e) {
      setError(message(e));
    }
    setBusy(null);
  };

  const remove = async () => {
    setStep("removing");
    setError(null);
    try {
      await api.remove(island.id);
    } catch (e) {
      setError(message(e));
      setStep("confirm");
      return;
    }
    const runnerId = island.boardServer?.runnerId;
    if (!runnerId) return onRemoved(null);
    try {
      if (!runners) throw new Error(NO_SHARING);
      await runners.deleteRunner(runnerId);
      onRemoved(null);
    } catch (e) {
      onRemoved({ island: island.name, runnerId, reason: leftoverReason(e) });
    }
  };

  return (
    <section className="island-part" aria-label="Estado">
      <p className="island-status">
        <span className={island.online ? "ai-ok" : "ai-no"} />
        {statusLine(island)}
      </p>
      <dl className="fields">
        <dt>Dónde</dt>
        <dd>{PLACEMENT_LABEL[island.placement]}</dd>
        <dt>Versión</dt>
        <dd>{island.version ?? "—"}</dd>
        <dt>Plan</dt>
        <dd>{planLine(island.plan) ?? (island.plan ? `Versión ${island.plan.number}` : "Sin plan")}</dd>
        {health && (
          <>
            <dt>Problemas</dt>
            <dd>{health}</dd>
          </>
        )}
        {(links || island.boardServer) && (
          <>
            <dt>Pizarras</dt>
            <dd>
              {boardLine(island, link)}
              {link?.status === "failed" && (
                <>
                  {" "}
                  <button type="button" className="link" onClick={() => links?.retry(island)}>
                    Reintentar
                  </button>
                </>
              )}
            </dd>
          </>
        )}
      </dl>
      <div className="island-actions">
        {island.placement === "CUSTOMER_NETWORK" && (
          <button type="button" className="secondary small" disabled={busy !== null} onClick={() => void act("enroll")}>
            {busy === "enroll" ? "Pidiendo…" : "Nueva clave de alta"}
          </button>
        )}
        {island.status === "ENROLLED" && (
          <button type="button" className="secondary small" disabled={busy !== null || !island.online} onClick={() => void act("restart")}>
            {busy === "restart" ? "Reiniciando…" : "Reiniciar"}
          </button>
        )}
        {step === "idle" && (
          <button type="button" className="link" onClick={() => setStep("confirm")}>
            Quitar isla
          </button>
        )}
      </div>
      {note && <output className="ai-muted">{note}</output>}
      {error && (
        <p className="ai-error" role="alert">
          {error}
        </p>
      )}
      {step !== "idle" && (
        <div className="reset-confirm" role="alertdialog" aria-label={`Quitar ${island.name}`}>
          <p>La isla deja de correr recetas y de responder a las pizarras compartidas, y su clave deja de servir.</p>
          <span className="confirm-actions">
            <button ref={confirmButton} type="button" className="danger" disabled={step === "removing"} onClick={() => void remove()}>
              {step === "removing" ? "Quitando…" : "Quitar isla"}
            </button>
            <button type="button" className="link" disabled={step === "removing"} onClick={() => setStep("idle")}>
              Cancelar
            </button>
          </span>
        </div>
      )}
      {enrollment && <EnrollmentPanel name={island.name} enrollment={enrollment} platform={platform} onDone={() => setEnrollment(null)} />}
    </section>
  );
}

const NO_KEY = "La isla todavía no tiene clave de cifrado.";

async function sendSealed(api: IslandsApi, sealer: Sealer, island: Island, connectionId: string): Promise<void> {
  if (!island.encryptionKey || !island.encryptionKeyId) throw new Error(NO_KEY);
  const { type, sealed } = await sealer.connection(connectionId, island.encryptionKey);
  await api.putConnection(island.id, connectionId, { type, sealed, encryptionKeyId: island.encryptionKeyId });
}

/** Seals with the island's key and sends; when the key changed meanwhile, once more with the new one. */
export async function sealAndSend(api: IslandsApi, sealer: Sealer, island: Island, connectionId: string): Promise<void> {
  try {
    await sendSealed(api, sealer, island, connectionId);
  } catch (e) {
    if (!(e instanceof IslandError && e.code === "stale_key")) throw e;
    await sendSealed(api, sealer, await api.get(island.id), connectionId);
  }
}

function Mark({ type }: Readonly<{ type: string }>) {
  return type in LOGOS ? <ServiceMark type={type as TypeId} size={18} /> : <span className="island-blank" aria-hidden="true" />;
}

function IslandConnections({ island, local, api, sealer, onChanged }: Readonly<{ island: Island; local: Connection[]; api: IslandsApi; sealer: Sealer; onChanged: () => void }>) {
  const [picked, setPicked] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mine = useMemo(() => new Map(local.map((c) => [c.id, c])), [local]);
  const sendable = local.filter((c) => !NOT_SENT.has(c.type));
  const install = island.effective?.connections.filter((c) => c.source === "install") ?? [];
  const opened = new Map(island.effective?.connections.filter((c) => c.source === "plan").map((c) => [c.name, c.usable]) ?? []);

  const run = async (name: string, work: () => Promise<void>) => {
    setBusy(name);
    setError(null);
    try {
      await work();
      onChanged();
    } catch (e) {
      setError(message(e));
    }
    setBusy(null);
  };
  const send = (connectionId: string) =>
    run(connectionId, async () => {
      await sealAndSend(api, sealer, island, connectionId);
      setPicked("");
    });

  return (
    <>
      {island.connections.length + install.length > 0 ? (
        <ul className="island-list" aria-label="Conexiones de la isla">
          {island.connections.map((c) => {
            const here = mine.get(c.name);
            const label = here?.name ?? otherComputer(c.type);
            const stale = c.encryptionKeyId !== island.encryptionKeyId;
            return (
              <li key={c.name} className="island-item">
                <Mark type={c.type} />
                <span className="island-item-main">
                  <span className="island-item-name">{label}</span>
                  <span className="app-sub">
                    {typeLabel(c.type)}
                    {c.updatedAt ? ` · enviada ${ago(c.updatedAt)}` : ""}
                  </span>
                  {stale && <span className="island-warn">Hay que volver a cifrarla</span>}
                  {!stale && opened.get(c.name) === false && <span className="island-warn">La isla no pudo abrirla</span>}
                </span>
                <span className="island-item-actions">
                  {stale && here && island.encryptionKey && (
                    <button type="button" className="secondary small" disabled={busy !== null} onClick={() => void send(c.name)}>
                      {busy === c.name ? "Cifrando…" : "Volver a cifrar"}
                    </button>
                  )}
                  <button type="button" className="link" aria-label={`Quitar ${label}`} disabled={busy !== null} onClick={() => void run(c.name, () => api.removeConnection(island.id, c.name))}>
                    Quitar
                  </button>
                </span>
              </li>
            );
          })}
          {install.map((c) => (
            <li key={`install:${c.name}`} className="island-item">
              <Mark type={c.type} />
              <span className="island-item-main">
                <span className="island-item-name">{c.name}</span>
                <span className="app-sub">{[typeLabel(c.type), "instalada en la isla", c.host, c.usable ? null : "no se puede usar"].filter(Boolean).join(" · ")}</span>
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="ai-muted">Sin conexiones.</p>
      )}
      {island.encryptionKey ? (
        <form
          className="island-add"
          onSubmit={(e) => {
            e.preventDefault();
            if (picked) void send(picked);
          }}
        >
          <select className="dialog-input" aria-label="Conexión de este computador" value={picked} onChange={(e) => setPicked(e.target.value)}>
            <option value="">Elige una conexión de este computador</option>
            {sendable.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} · {typeLabel(c.type)}
              </option>
            ))}
          </select>
          <button type="submit" className="secondary small" disabled={!picked || busy !== null}>
            {busy && busy === picked ? "Enviando…" : "Enviar a la isla"}
          </button>
        </form>
      ) : (
        <p className="ai-muted">Puedes enviarle conexiones cuando la isla se dé de alta.</p>
      )}
      {error && (
        <p className="ai-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

function Runs({ runs, error, title }: Readonly<{ runs: Run[] | null; error: string | null; title: (recipe: string) => string }>) {
  if (error && !runs)
    return (
      <p className="ai-error" role="alert">
        {error}
      </p>
    );
  if (runs === null) return <p className="ai-muted">Abriendo ejecuciones…</p>;
  if (!runs.length) return <p className="ai-muted">Sin ejecuciones todavía.</p>;
  return (
    <ul className="island-list" aria-label="Ejecuciones de la isla">
      {runs.map((r) => {
        const tables = tablesLine(r);
        return (
          <li key={r.id} className="island-item">
            <span className={r.status === "ok" ? "ai-ok island-dot" : "island-dot failed"} />
            <span className="island-item-main">
              <span className="island-item-name" title={new Date(r.startedAt).toLocaleString("es-CL")}>
                {title(r.recipe)}
              </span>
              <span className="app-sub">{runLine(r)}</span>
              {tables && <span className="app-sub">{tables}</span>}
              {r.error && <span className="ai-error">{runErrorText(r.error)}</span>}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

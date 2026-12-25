import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { IslandError, PLACEMENTS, type Enrollment, type Island, type IslandsApi, type Placement } from "../../platform/islands";
import { nativeSealer, type Sealer } from "../../platform/seal";
import type { CatalogRecipe } from "../../recipes/types";
import type { SharingApi } from "../../sharing/api";
import { message } from "../connections/CredentialForm";
import { ChevronIcon, ServerIcon } from "../icons";
import { BoardServerLinks, type LinkDeps, type LinkState } from "./boardServer";
import { EnrollmentPanel } from "./Enrollment";
import { IslandPage, latestAnswers, leftoverReason, leftoverText, REFRESH_MS, type Leftover } from "./IslandPage";
import { lastRunLine, PLACEMENT_LABEL, planLine, statusLine } from "./text";
import "./islands.css";

export interface IslandsProps {
  api: IslandsApi;
  /** The active organisation; the section starts over when it changes. */
  organization: string;
  /** The platform base URL the island connects to. */
  platform: string;
  /** The sharing server once it is ready: each enrolled island gets a runner there. */
  boards: { api: Pick<SharingApi, "createRunner" | "deleteRunner">; server: string } | null;
  catalog: () => Promise<CatalogRecipe[]>;
  sealer?: Sealer;
}

const PLACEMENT_HINT: Record<Placement, string> = {
  CUSTOMER_NETWORK: "Tu equipo la instala con Docker.",
  MICROBOXLABS_CLOUD: "Microboxlabs la instala.",
};

function Crumbs({ name, onList }: Readonly<{ name: string | null; onList: () => void }>) {
  return (
    <h2 className="island-crumbs">
      <span className="crumb">
        {name === null ? (
          <span className="crumb-here">Islas</span>
        ) : (
          <button type="button" className="crumb-link" onClick={onList}>
            Islas
          </button>
        )}
      </span>
      {name !== null && (
        <span className="crumb">
          <span className="crumb-sep" aria-hidden="true">
            ›
          </span>
          <span className="crumb-here" aria-current="page">
            {name}
          </span>
        </span>
      )}
    </h2>
  );
}

/** The Islas section of Settings: the organisation's islands, adding one, and the page of each. */
export function Islands({ api, platform, boards, catalog, sealer = nativeSealer }: Readonly<IslandsProps>) {
  const [open, setOpen] = useState<{ id: string; name: string } | null>(null);
  const [islands, setIslands] = useState<Island[] | null>(null);
  const [error, setError] = useState<IslandError | Error | null>(null);
  const [leftover, setLeftover] = useState<Leftover | null>(null);
  const [adding, setAdding] = useState(false);
  const [created, setCreated] = useState<{ island: Island; enrollment: Enrollment | null } | null>(null);
  const deps = useRef<LinkDeps | null>(null);
  deps.current = boards ? { runners: boards.api, server: boards.server, islands: api, sealer } : null;
  const [allLinks] = useState(() => new BoardServerLinks(() => deps.current));
  useSyncExternalStore(allLinks.subscribe, () => allLinks.version);
  const links = boards ? allLinks : null;
  const runners = boards?.api ?? null;

  const [answers] = useState(latestAnswers);
  const reload = useCallback(() => {
    const fresh = answers.next();
    api.list().then(
      (list) => {
        if (!fresh()) return;
        setIslands(list);
        setError(null);
        links?.sync(list);
      },
      (e: unknown) => fresh() && setError(e instanceof Error ? e : new Error(String(e))),
    );
  }, [api, links, answers]);
  useEffect(() => {
    if (open) return;
    reload();
    const timer = setInterval(reload, REFRESH_MS);
    return () => {
      clearInterval(timer);
      answers.reset();
    };
  }, [reload, open, answers]);

  const forbidden = error instanceof IslandError && error.status === 403;
  const list = () => setOpen(null);
  const deleteLeftover = async (l: Leftover) => {
    if (!runners) return;
    try {
      await runners.deleteRunner(l.runnerId);
      setLeftover(null);
    } catch (e) {
      setLeftover({ ...l, reason: leftoverReason(e) });
    }
  };

  if (open) {
    return (
      <div className="islands">
        <Crumbs name={open.name} onList={list} />
        <IslandPage
          id={open.id}
          api={api}
          platform={platform}
          catalog={catalog}
          sealer={sealer}
          links={links}
          runners={runners}
          onRemoved={(left) => {
            setOpen(null);
            setLeftover(left);
            setIslands((all) => all?.filter((i) => i.id !== open.id) ?? null);
          }}
        />
      </div>
    );
  }

  return (
    <div className="islands">
      <Crumbs name={null} onList={list} />
      <p className="ai-intro">Una isla corre las recetas de tu organización y responde las consultas de sus pizarras compartidas.</p>
      {created && (
        <Created
          created={created}
          platform={platform}
          onDone={() => {
            setCreated(null);
            reload();
          }}
        />
      )}
      {adding && (
        <NewIsland
          api={api}
          onCreated={(c) => {
            setAdding(false);
            setCreated(c);
            reload();
          }}
          onCancel={() => setAdding(false)}
        />
      )}
      {!adding && !created && !forbidden && (
        <button type="button" className="primary small islands-add" onClick={() => setAdding(true)}>
          Agregar isla
        </button>
      )}
      {leftover && (
        <p className="ai-error" role="alert">
          {leftoverText(leftover)}{" "}
          {runners && (
            <button type="button" className="link" onClick={() => void deleteLeftover(leftover)}>
              Reintentar
            </button>
          )}
        </p>
      )}
      {error && (
        <p className="ai-error" role="alert">
          {message(error)}{" "}
          {!forbidden && (
            <button type="button" className="link" onClick={reload}>
              Reintentar
            </button>
          )}
        </p>
      )}
      {islands === null && !error && <p className="ai-muted">Abriendo islas…</p>}
      {islands?.length === 0 && !forbidden && <p className="ai-muted">Sin islas todavía.</p>}
      {!forbidden &&
        islands?.map((island) => (
          <IslandRow key={island.id} island={island} link={links?.stateOf(island) ?? null} onOpen={() => setOpen({ id: island.id, name: island.name })} />
        ))}
    </div>
  );
}

function IslandRow({ island, link, onOpen }: Readonly<{ island: Island; link: LinkState | null; onOpen: () => void }>) {
  const status = statusLine(island);
  const facts = [PLACEMENT_LABEL[island.placement], island.version && `versión ${island.version}`, planLine(island.plan), lastRunLine(island.lastRun)].filter(Boolean).join(" · ");
  return (
    <button type="button" className={island.online ? "app-row island-row on" : "app-row island-row"} aria-label={`${island.name}, ${status}`} onClick={onOpen}>
      <span className={island.online ? "island-mark on" : "island-mark"}>
        <ServerIcon />
      </span>
      <span className="app-main">
        <span className="app-name">{island.name}</span>
        <span className="app-sub">
          <span className={island.online ? "ai-ok" : "ai-no"} />
          {status}
        </span>
        <span className="app-sub">{facts}</span>
        {link?.status === "failed" && <span className="ai-error">Pizarras compartidas: {link.message}</span>}
      </span>
      <span className="island-go" aria-hidden="true">
        <ChevronIcon />
      </span>
    </button>
  );
}

function NewIsland({ api, onCreated, onCancel }: Readonly<{ api: IslandsApi; onCreated: (c: { island: Island; enrollment: Enrollment | null }) => void; onCancel: () => void }>) {
  const [name, setName] = useState("");
  const [placement, setPlacement] = useState<Placement>("CUSTOMER_NETWORK");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameField = useRef<HTMLInputElement>(null);
  useEffect(() => nameField.current?.focus(), []);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onCreated(await api.create(name.trim(), placement));
    } catch (err) {
      setError(message(err));
      setBusy(false);
    }
  };
  return (
    <form className="island-panel" aria-label="Agregar isla" onSubmit={submit}>
      <label className="island-label">
        <span>Nombre de la isla</span>
        <input ref={nameField} className="dialog-input" value={name} maxLength={80} placeholder="Bodega central" onChange={(e) => setName(e.target.value)} />
      </label>
      <fieldset className="island-placements">
        <legend>Dónde corre</legend>
        {PLACEMENTS.map((p) => (
          <label key={p} className="island-choice">
            <input type="radio" name="placement" value={p} checked={placement === p} onChange={() => setPlacement(p)} />
            <span>
              {PLACEMENT_LABEL[p]}
              <span className="app-sub">{PLACEMENT_HINT[p]}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {error && (
        <p className="ai-error" role="alert">
          {error}
        </p>
      )}
      <span className="island-actions">
        <button type="submit" className="primary small" disabled={busy || !name.trim()}>
          {busy ? "Creando…" : "Crear isla"}
        </button>
        <button type="button" className="link" disabled={busy} onClick={onCancel}>
          Cancelar
        </button>
      </span>
    </form>
  );
}

function Created({ created, platform, onDone }: Readonly<{ created: { island: Island; enrollment: Enrollment | null }; platform: string; onDone: () => void }>) {
  const { island, enrollment } = created;
  if (enrollment) return <EnrollmentPanel name={island.name} enrollment={enrollment} platform={platform} onDone={onDone} />;
  const cloud = island.placement === "MICROBOXLABS_CLOUD";
  return (
    <section className="island-panel" aria-label={`Isla ${island.name}`}>
      <h3>«{island.name}» quedó creada</h3>
      <p className="ai-muted">{cloud ? "Microboxlabs instala la isla. Aparece aquí cuando se conecte." : "Pide su clave de alta en la página de la isla."}</p>
      <span className="island-actions">
        <button type="button" className="primary small" onClick={onDone}>
          Listo
        </button>
      </span>
    </section>
  );
}

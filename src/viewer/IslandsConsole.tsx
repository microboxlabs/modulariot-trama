// The islands console at /islands: an organisation's administrators add, watch, restart and remove its islands.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { platformClient } from "../platform/client";
import { ADMINS_ONLY, IslandError, islandsApi, type Enrollment, type Island, type IslandsApi } from "../platform/islands";
import { listScopes } from "../platform/organization";
import { sharingApi } from "../sharing/api";
import type { Organization } from "../sharing/contract";
import { TramaMark } from "../ui/Logo";
import { EnrollmentPanel } from "../ui/islands/Enrollment";
import { latestAnswers, leftoverReason, leftoverText, REFRESH_MS, type Leftover } from "../ui/islands/IslandPage";
import { healthLine, lastRunLine, statusLine, transportLine } from "../ui/islands/text";
import { viewerToken } from "./auth";
import "../ui/islands/islands.css";
import "./console.css";

export const CONSOLE_PATH = "/islands";
const ORG_KEY = "trama.islands.organization";

const remembered = () => {
  try {
    return localStorage.getItem(ORG_KEY);
  } catch {
    return null;
  }
};

const remember = (slug: string) => {
  try {
    localStorage.setItem(ORG_KEY, slug);
  } catch {
    // Private mode: the choice lasts until the page closes.
  }
};

/** The remembered organisation when it is still one of `orgs`, else the first. */
export function pickOrganization(orgs: readonly Organization[], saved: string | null): string | null {
  return orgs.find((o) => o.slug === saved)?.slug ?? orgs[0]?.slug ?? null;
}

const RESTART_NOTICE_MS = 45_000;

/** Over HTTP the island hears the restart at its next poll, up to 30 s later. */
export const restartNotice = (island: Island) =>
  island.transport === "http" ? "Reinicio pedido: la isla lo recibe en su próxima consulta, dentro de 30 s." : "Reinicio pedido.";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface IslandsConsoleProps {
  /** The platform API base, from the server's info. */
  platform: string;
  /** The platform refused the session. */
  onExpired: () => void;
  actions: ReactNode;
}

export function IslandsConsole({ platform, onExpired, actions }: Readonly<IslandsConsoleProps>) {
  const expired = useRef(onExpired);
  expired.current = onExpired;
  const client = useMemo(
    () =>
      platformClient(platform, {
        token: () => {
          const token = viewerToken();
          if (token === null) expired.current();
          return token;
        },
        refresh: async () => {
          expired.current();
          return false;
        },
      }),
    [platform],
  );
  const [orgs, setOrgs] = useState<Organization[] | null>(null);
  const [slug, setSlug] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    listScopes(client).then(
      ({ organizations }) => {
        setOrgs(organizations);
        setSlug(pickOrganization(organizations, remembered()));
      },
      (e: unknown) => setError(messageOf(e)),
    );
  }, [client]);

  const choose = (next: string) => {
    const org = orgs?.find((o) => o.slug === next);
    if (!org) return;
    remember(org.slug);
    setSlug(org.slug);
  };

  let body: ReactNode;
  if (error) body = <p className="console-note" role="alert">No se pudieron leer tus organizaciones. {error}</p>;
  else if (!orgs) body = <p className="console-note" aria-busy="true">Cargando…</p>;
  else if (!slug) body = <p className="console-note">Tu cuenta no pertenece a ninguna organización de ModularIoT.</p>;
  else body = <OrganizationIslands key={slug} api={islandsApi(client, slug)} slug={slug} platform={platform} />;

  return (
    <div className="console">
      <header className="console-head">
        <TramaMark size={22} />
        <h1>Islas</h1>
        {orgs && orgs.length > 1 && slug && (
          <select className="dialog-input" aria-label="Organización" value={slug} onChange={(e) => choose(e.target.value)}>
            {orgs.map((o) => (
              <option key={o.slug} value={o.slug}>
                {o.name}
              </option>
            ))}
          </select>
        )}
        {orgs?.length === 1 && <span className="console-org">{orgs[0].name}</span>}
        <span className="shared-actions">{actions}</span>
      </header>
      <main className="console-main">{body}</main>
    </div>
  );
}

function OrganizationIslands({ api, slug, platform }: Readonly<{ api: IslandsApi; slug: string; platform: string }>) {
  const [islands, setIslands] = useState<Island[] | null>(null);
  const [error, setError] = useState<IslandError | Error | null>(null);
  const [install, setInstall] = useState<{ name: string; enrollment: Enrollment } | null>(null);
  const [leftover, setLeftover] = useState<Leftover | null>(null);
  const runners = useMemo(() => sharingApi(location.origin, () => viewerToken(), undefined, () => slug), [slug]);
  const [answers] = useState(latestAnswers);

  const reload = useCallback(() => {
    const fresh = answers.next();
    api.list().then(
      (list) => {
        if (!fresh()) return;
        setIslands(list);
        setError(null);
      },
      (e: unknown) => fresh() && setError(e instanceof Error ? e : new Error(String(e))),
    );
  }, [api, answers]);

  useEffect(() => {
    reload();
    const timer = setInterval(reload, REFRESH_MS);
    return () => {
      clearInterval(timer);
      answers.reset();
    };
  }, [reload, answers]);

  if (error instanceof IslandError && error.status === 403) return <p className="console-note" role="alert">{ADMINS_ONLY}</p>;

  const removed = async (island: Island) => {
    answers.reset();
    setIslands((all) => all?.filter((i) => i.id !== island.id) ?? null);
    reload();
    const runnerId = island.boardServer?.runnerId;
    if (!runnerId) return;
    try {
      await runners.deleteRunner(runnerId);
    } catch (e) {
      setLeftover({ island: island.name, runnerId, reason: leftoverReason(e) });
    }
  };

  return (
    <>
      <p className="ai-intro">Una isla corre las recetas de tu organización y responde las consultas de sus pizarras compartidas. Instálala en un servidor de tu nube o de tu red: solo necesita salida por HTTPS.</p>
      {install ? (
        <EnrollmentPanel name={install.name} enrollment={install.enrollment} platform={platform} onDone={() => setInstall(null)} />
      ) : (
        <NewIsland api={api} onCreated={(name, enrollment) => {
          setInstall({ name, enrollment });
          reload();
        }} />
      )}
      {leftover && (
        <p className="console-note" role="alert">
          {leftoverText(leftover)}
        </p>
      )}
      {error && <p className="console-note" role="alert">{error.message}</p>}
      {islands === null && !error && <p className="console-note" aria-busy="true">Cargando…</p>}
      {islands?.length === 0 && <p className="console-note">Tu organización todavía no tiene islas.</p>}
      {islands && islands.length > 0 && (
        <ul className="island-list">
          {islands.map((island) => (
            <IslandItem key={island.id} island={island} api={api} onInstall={(enrollment) => setInstall({ name: island.name, enrollment })} onRemoved={() => void removed(island)} onChanged={reload} />
          ))}
        </ul>
      )}
    </>
  );
}

function NewIsland({ api, onCreated }: Readonly<{ api: IslandsApi; onCreated: (name: string, enrollment: Enrollment) => void }>) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const submit = async () => {
    const clean = name.trim();
    if (!clean) return setProblem("Escribe un nombre para la isla.");
    setBusy(true);
    setProblem(null);
    try {
      const { enrollment } = await api.create(clean, "CUSTOMER_NETWORK");
      setName("");
      if (enrollment) onCreated(clean, enrollment);
    } catch (e) {
      setProblem(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="island-panel console-new" onSubmit={(e) => {
      e.preventDefault();
      void submit();
    }}>
      <label className="island-label">
        <span>Nueva isla</span>
        <input className="dialog-input" value={name} placeholder="Ej.: Planta Norte, nube de producción" maxLength={120} onChange={(e) => setName(e.target.value)} />
      </label>
      {problem && <p className="island-warn" role="alert">{problem}</p>}
      <span className="island-actions">
        <button type="submit" className="primary small" disabled={busy}>
          {busy ? "Creando…" : "Crear isla"}
        </button>
      </span>
    </form>
  );
}

interface ItemProps {
  island: Island;
  api: IslandsApi;
  onInstall: (enrollment: Enrollment) => void;
  onRemoved: () => void;
  onChanged: () => void;
}

function IslandItem({ island, api, onInstall, onRemoved, onChanged }: Readonly<ItemProps>) {
  const [busy, setBusy] = useState<"restart" | "enroll" | "remove" | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [restarting, setRestarting] = useState(false);
  useEffect(() => {
    if (!restarting) return;
    const timer = setTimeout(() => setRestarting(false), RESTART_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [restarting]);
  const run = async (what: "restart" | "enroll" | "remove", action: () => Promise<void>) => {
    setBusy(what);
    setProblem(null);
    try {
      await action();
    } catch (e) {
      setProblem(messageOf(e));
    } finally {
      setBusy(null);
    }
  };
  const lines = [island.version ? `Versión ${island.version}` : null, transportLine(island), healthLine(island), lastRunLine(island.lastRun)].filter((l): l is string => !!l);
  return (
    <li className="island-item">
      <span className={island.online ? "dot island-dot online" : "dot island-dot"} aria-hidden="true" />
      <span className="island-item-main">
        <span className="island-item-name">{island.name}</span>
        <span className="ai-muted">{statusLine(island)}</span>
        {lines.map((line) => (
          <span key={line} className="ai-muted">
            {line}
          </span>
        ))}
        {restarting && <output className="ai-muted">{restartNotice(island)}</output>}
        {problem && <span className="island-warn" role="alert">{problem}</span>}
        {confirming && (
          <span className="reset-confirm" role="alertdialog" aria-label={`Quitar ${island.name}`}>
            <span>La isla deja de recibir su plan y se desconecta. Esto no se puede deshacer.</span>
            <span className="confirm-actions">
              <button type="button" className="danger" disabled={busy !== null} onClick={() => void run("remove", async () => {
                await api.remove(island.id);
                onRemoved();
              })}>
                {busy === "remove" ? "Quitando…" : "Quitar isla"}
              </button>
              <button type="button" className="link" disabled={busy !== null} onClick={() => setConfirming(false)}>
                Cancelar
              </button>
            </span>
          </span>
        )}
      </span>
      {!confirming && (
        <span className="island-item-actions">
          {island.status === "ENROLLED" && (
            <button type="button" className="secondary small" disabled={busy !== null || !island.online} onClick={() => void run("restart", async () => {
              await api.restart(island.id);
              setRestarting(true);
              onChanged();
            })}>
              {busy === "restart" ? "Reiniciando…" : "Reiniciar"}
            </button>
          )}
          {island.status === "PENDING" && island.placement === "CUSTOMER_NETWORK" && (
            <button type="button" className="secondary small" disabled={busy !== null} onClick={() => void run("enroll", async () => onInstall(await api.enroll(island.id)))}>
              {busy === "enroll" ? "Creando clave…" : "Nueva clave de alta"}
            </button>
          )}
          <button type="button" className="link" disabled={busy !== null} onClick={() => setConfirming(true)}>
            Quitar
          </button>
        </span>
      )}
    </li>
  );
}

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { APPS, appInfo, byProvider, connected, type AiApps, type AppId, type AppInfo, type AppStatus, type ProviderId } from "../ai/apps";
import type { ActivityLog } from "../mcp/activity";
import { TramaMark } from "./Logo";
import { AppMark } from "./AppMark";
import { InstallHint } from "./AiSettings";
import { promptFor } from "./Composer";

const WAVE_MS = 1100;

function useReducedMotion() {
  const [reduced, setReduced] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  useEffect(() => {
    const m = window.matchMedia("(prefers-reduced-motion: reduce)");
    const on = (e: MediaQueryListEvent) => setReduced(e.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return reduced;
}

export const TRY_LINE = "Crea en Trama una pizarra con los 5 pasos para lanzar un producto, conectados en orden.";

interface Props {
  apps: AiApps;
  activity: ActivityLog;
  board: { id: string; title: string } | null;
  /** A prompt the person wrote in the composer before anything was connected. */
  pending: string;
  onDismiss: () => void;
  onWithoutAi: () => void;
  /** The first MCP call arrived: onboarding is over. */
  onDone: () => void;
}

type Choice = "chat" | "cli" | null;

/** Typewriter line under the cluster: Trama says what it is doing. */
function Say({ text }: { text: string }) {
  const [shown, setShown] = useState(text);
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setShown(text);
      return;
    }
    let i = 0;
    setShown("");
    const id = window.setInterval(() => {
      i += 2;
      setShown(text.slice(0, i));
      if (i >= text.length) clearInterval(id);
    }, 18);
    return () => clearInterval(id);
  }, [text]);
  return (
    <p className="ob-say" aria-live="polite">
      <span className="ob-say-dot" aria-hidden="true" />
      <span>{shown}</span>
      <span className="sr-only">{text}</span>
    </p>
  );
}

function names(list: AppInfo[]) {
  const n = list.map((a) => a.name);
  return n.length > 1 ? `${n.slice(0, -1).join(", ")} y ${n[n.length - 1]}` : n[0];
}

export function Onboarding({ apps, activity, board, pending, onDismiss, onWithoutAi, onDone }: Props) {
  const snap = useSyncExternalStore(apps.subscribe, apps.get);
  const act = useSyncExternalStore(activity.subscribe, activity.get);
  const startedAt = useMemo(() => Date.now(), []);
  const [choice, setChoice] = useState<Choice>(null);
  const [listening, setListening] = useState(false);
  const [restarted, setRestarted] = useState(false);
  const [copied, setCopied] = useState(false);
  const [pick, setPick] = useState<Partial<Record<ProviderId, AppId>>>({});
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!snap.status && !snap.detecting) void apps.detect();
  }, [apps, snap.status, snap.detecting]);

  useEffect(() => {
    if (act && act.at > startedAt) onDone();
  }, [act, startedAt, onDone]);

  const status = (id: AppId) => snap.status?.find((s) => s.id === id);
  const installed = APPS.filter((a) => status(a.id)?.installed);
  const linked = APPS.filter((a) => connected(status(a.id)));
  const groups = byProvider(installed).map((g) => ({
    ...g,
    app: (g.apps.find((a) => a.id === pick[g.id]) ?? g.apps.find((a) => connected(status(a.id))) ?? g.apps[0]),
  }));
  const active = apps.activeApp();
  const target: AppInfo = appInfo(
    active ?? groups.find((g) => connected(status(g.app.id)))?.app.id ?? groups[0]?.app.id ?? "claude-desktop",
  );
  const targetStatus = status(target.id);
  const isLinked = connected(targetStatus);
  const scanning = !snap.status;
  const nothing = !scanning && installed.length === 0;
  const needsRestart = isLinked && !!targetStatus?.needsRestart && !restarted;
  const line = pending || TRY_LINE;

  const phase = scanning ? "scan" : nothing ? "choose" : !isLinked ? "connect" : needsRestart ? "restart" : listening ? "listen" : "try";

  useEffect(() => {
    root.current?.querySelector<HTMLElement>("[data-primary]")?.focus({ preventScroll: true });
  }, [phase, choice]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !(e.target as HTMLElement).closest?.(".composer")) onDismiss();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onDismiss]);

  const cards = nothing ? [] : groups.length ? groups : byProvider(APPS.slice(0, 1)).map((g) => ({ ...g, app: g.apps[0] }));
  const shownApps = cards.map((g) => g.app);
  const rows = phase === "choose" ? 3 : shownApps.length;
  const mapH = Math.max(360, rows * 96);
  const linkPath = (i: number) => {
    const y1 = mapH / 2;
    const y2 = mapH / 2 + (i - (rows - 1) / 2) * 92;
    return `M250 ${y1} C 315 ${y1}, 335 ${y2}, 400 ${y2}`;
  };

  const reduced = useReducedMotion();
  const [wave, setWave] = useState({ index: -1, n: 0 });
  useEffect(() => {
    setWave({ index: -1, n: 0 });
    if (reduced || !(phase === "connect" || phase === "choose" || phase === "scan") || rows < 1) return;
    let n = 0;
    const id = window.setInterval(() => {
      setWave({ index: n % (rows + 1) < rows ? n % (rows + 1) : -1, n });
      n++;
    }, WAVE_MS);
    return () => clearInterval(id);
  }, [reduced, phase, rows]);

  const linkedIds = shownApps.filter((a) => connected(status(a.id))).map((a) => a.id).join(",");
  const seen = useRef<Set<string> | null>(null);
  const [bursts, setBursts] = useState<Record<string, number>>({});
  useEffect(() => {
    const now = new Set(linkedIds ? linkedIds.split(",") : []);
    const before = seen.current;
    seen.current = now;
    if (!before || reduced) return;
    const fresh = [...now].filter((id) => !before.has(id));
    if (fresh.length) setBursts((b) => ({ ...b, ...Object.fromEntries(fresh.map((id) => [id, Date.now()])) }));
  }, [linkedIds, reduced]);

  const say =
    phase === "scan"
      ? "Busco las apps de IA de este equipo…"
      : phase === "choose"
        ? "No encontré apps de IA. Elige cómo quieres trabajar y te guío."
        : phase === "connect"
          ? `Encontré ${names(installed)}. Conecta ${target.name}: le doy acceso a tus pizarras, nada más.`
          : phase === "restart"
            ? `Listo. Cierra ${target.name} del todo y vuelve a abrirlo para que cargue Trama.`
            : phase === "listen"
              ? `Escuchando. Cuando ${target.name} use Trama, su primera nota aparece aquí.`
              : `Conectado. Ahora pídele algo a ${target.name}.`;

  const tryIt = async () => {
    setListening(true);
    try {
      const { prefilled } = await apps.send(target.id, promptFor(line, board));
      if (!prefilled) {
        await navigator.clipboard.writeText(line).catch(() => {});
        setCopied(true);
      }
    } catch {
      await navigator.clipboard.writeText(line).catch(() => {});
      setCopied(true);
    }
  };

  return (
    <div className="onboarding" ref={root} role="region" aria-label="Conecta tu IA a Trama">
      <div className="ob-cluster">
        <h2 className="ob-title">
          {phase === "choose" ? "Trama dibuja con tu IA." : phase === "listen" ? "Habla con tu IA. Trama dibuja." : "Trama trabaja con la IA que ya usas."}
        </h2>

        <div className={`ob-map phase-${phase}`} style={{ minHeight: mapH }}>
          <svg className="ob-links" viewBox={`0 0 880 ${mapH}`} preserveAspectRatio="none" aria-hidden="true">
            {Array.from({ length: rows }, (_, i) => i).map((i) => {
              const app = shownApps[i];
              const on = !!app && connected(status(app.id));
              const d = linkPath(i);
              const burst = app ? bursts[app.id] : undefined;
              return (
                <g key={i}>
                  <path className={on ? "ob-link on" : "ob-link"} d={d} pathLength={1} />
                  {wave.index === i && !on && (
                    <circle key={`w${wave.n}`} r="2.6" className="ob-spark">
                      <animateMotion dur="0.9s" fill="freeze" path={d} />
                    </circle>
                  )}
                  {burst && (
                    <circle key={`b${burst}`} r="4" className="ob-spark on">
                      <animateMotion dur="0.8s" fill="freeze" path={d} />
                      <animate attributeName="opacity" values="1;1;0" keyTimes="0;0.75;1" dur="1s" fill="freeze" />
                    </circle>
                  )}
                </g>
              );
            })}
          </svg>

          <div className={phase === "listen" ? "ob-trama listening" : "ob-trama"}>
            <TramaMark size={40} />
            <div>
              <div className="ob-card-title">Trama</div>
              <div className="ob-card-sub">{scanning ? "Buscando…" : linked.length ? "MCP conectado" : "MCP listo"}</div>
            </div>
          </div>

          <div className="ob-apps">
            {phase === "choose" ? (
              <Choices apps={apps} choice={choice} setChoice={setChoice} onWithoutAi={onWithoutAi} wave={wave.index} />
            ) : (
              cards.map(({ app: a, apps: inGroup, id: provider }, i) => (
                <AppCard
                  key={provider}
                  alts={inGroup.filter((x) => x.id !== a.id)}
                  onSwitch={(id) => setPick((p) => ({ ...p, [provider]: id }))}
                  info={a}
                  wave={wave.index === i}
                  burst={!!bursts[a.id]}
                  s={status(a.id)}
                  primary={a.id === target.id}
                  busy={snap.busy[a.id]}
                  error={snap.error?.id === a.id ? snap.error.message : null}
                  index={i}
                  onConnect={() => apps.connect(a.id).then(() => apps.setActive(a.id))}
                  onPick={() => apps.setActive(a.id)}
                  apps={apps}
                />
              ))
            )}
          </div>
        </div>

        <Say text={say} />

        <div className="ob-actions">
          {phase === "restart" && (
            <button className="primary" data-primary onClick={() => setRestarted(true)}>
              Ya lo reabrí
            </button>
          )}
          {(phase === "try" || phase === "listen") && (
            <div className="ob-try">
              <p className="ob-try-label">{pending ? "Tu mensaje:" : "Dile esto:"}</p>
              <blockquote className="ob-quote">{line}</blockquote>
              <div className="ob-try-buttons">
                <button className="primary" data-primary onClick={tryIt}>
                  {appInfo(target.id).kind === "chat" ? `Abrir ${target.name} con este mensaje` : `Abrir ${target.name} en la terminal`}
                </button>
                <button
                  className="link"
                  onClick={async () => {
                    await navigator.clipboard.writeText(line).catch(() => {});
                    setCopied(true);
                    setListening(true);
                  }}
                >
                  {copied ? "Copiado" : "Copiar"}
                </button>
              </div>
            </div>
          )}
          <button className="link ob-later" onClick={onDismiss}>
            Ahora no
          </button>
        </div>
      </div>
    </div>
  );
}

interface CardProps {
  info: AppInfo;
  /** The travelling emphasis is on this card. */
  wave: boolean;
  /** Just connected: play the arrival glow. */
  burst: boolean;
  /** Other installed apps of the same provider. */
  alts: AppInfo[];
  onSwitch: (id: AppId) => void;
  s?: AppStatus;
  primary: boolean;
  busy?: string;
  error: string | null;
  index: number;
  onConnect: () => void;
  onPick: () => void;
  apps: AiApps;
}

function AppCard({ info, wave, burst, alts, onSwitch, s, primary, busy, error, index, onConnect, onPick, apps }: CardProps) {
  const on = connected(s);
  return (
    <div
      className={`ob-app${primary ? " primary" : ""}${on ? " on" : ""}${busy === "connect" ? " connecting" : ""}${wave ? " wave" : ""}${burst && on ? " arrived" : ""}`}
      style={{ animationDelay: `${120 + index * 90}ms` }}
    >
      <AppMark id={info.id} size={36} dim={!!s && !s.installed} />
      <div className="ob-app-main">
        <div className="ob-card-title">{info.name}</div>
        <div className="ob-card-sub">
          {on ? "Conectado a Trama" : s?.installed ? info.pitch : "No instalado"}
          {s?.signedIn === false && " · sin sesión"}
        </div>
        {s && !s.installed && <InstallHint info={info} apps={apps} />}
        {alts.length > 0 && (
          <div className="ob-alts">
            También:
            {alts.map((a) => (
              <button key={a.id} className="link" onClick={() => onSwitch(a.id)}>
                {a.name}
              </button>
            ))}
          </div>
        )}
        {error && <div className="ai-error">{error}</div>}
      </div>
      {s?.installed && !on && (
        <button
          className={primary ? "primary" : "secondary small"}
          data-primary={primary ? "" : undefined}
          disabled={!!busy}
          onClick={onConnect}
        >
          {busy === "connect" ? "Conectando…" : "Conectar"}
        </button>
      )}
      {on && !primary && (
        <button className="link" onClick={onPick}>
          Usar esta
        </button>
      )}
      {on && primary && <span className="ob-check" aria-label="Conectado" />}
    </div>
  );
}

function Choices({
  apps,
  choice,
  setChoice,
  onWithoutAi,
  wave,
}: {
  apps: AiApps;
  choice: Choice;
  setChoice: (c: Choice) => void;
  onWithoutAi: () => void;
  wave: number;
}) {
  const desktop = appInfo("claude-desktop");
  const cli = appInfo("claude-code");
  const waitForAny = () => apps.watch((s) => !!s.status?.some((x) => x.installed));
  return (
    <>
      <div className={`ob-app primary${choice === "cli" ? " chosen" : ""}${wave === 0 ? " wave" : ""}`} style={{ animationDelay: "120ms" }}>
        <AppMark id="claude-code" size={36} dim />
        <div className="ob-app-main">
          <div className="ob-card-title">
            Claude Code <span className="ob-rec">Recomendado</span>
          </div>
          <div className="ob-card-sub">Agente en la terminal con tu plan de Claude. Le pides algo y Trama lo dibuja.</div>
          {choice === "cli" && (
            <>
              <InstallHint info={cli} apps={apps} />
              <p className="ob-wait">Pégalo en la terminal; sigo aquí en cuanto aparezca.</p>
            </>
          )}
        </div>
        {choice !== "cli" && (
          <button
            className="primary"
            data-primary
            onClick={() => {
              setChoice("cli");
              waitForAny();
            }}
          >
            Instalar
          </button>
        )}
      </div>
      <div className={`ob-app${choice === "chat" ? " chosen" : ""}${wave === 1 ? " wave" : ""}`} style={{ animationDelay: "210ms" }}>
        <AppMark id="claude-desktop" size={36} dim />
        <div className="ob-app-main">
          <div className="ob-card-title">Claude Desktop</div>
          <div className="ob-card-sub">Para quien prefiere no usar la terminal: conversas en la app de Claude.</div>
          {choice === "chat" && <p className="ob-wait">Instálalo; sigo aquí en cuanto aparezca.</p>}
        </div>
        <button
          className="secondary small"
          onClick={() => {
            setChoice("chat");
            void apps.openPage(desktop.page);
            waitForAny();
          }}
        >
          Descargar
        </button>
      </div>
      <div className={`ob-app quiet${wave === 2 ? " wave" : ""}`} style={{ animationDelay: "300ms" }}>
        <span className="ob-none" aria-hidden="true">–</span>
        <div className="ob-app-main">
          <div className="ob-card-title">Seguir sin IA</div>
          <div className="ob-card-sub">Usa la pizarra a mano. Trama te lo vuelve a ofrecer desde abajo.</div>
        </div>
        <button className="link" onClick={onWithoutAi}>
          Seguir
        </button>
      </div>
    </>
  );
}

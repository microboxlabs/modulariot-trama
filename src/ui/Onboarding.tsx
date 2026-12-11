import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { APPS, appInfo, byProvider, connected, type AiApps, type AppId, type AppInfo, type AppStatus, type ProviderId } from "../ai/apps";
import type { ActivityLog } from "../mcp/activity";
import { AppMark } from "./AppMark";
import { InkBurst } from "./onboarding/InkBurst";
import { LiveMark, type LiveMarkHandle } from "./onboarding/LiveMark";
import { MOTION, motionVars } from "./onboarding/motion";
import { InstallHint } from "./AiSettings";
import { promptFor } from "./Composer";
import { usageStatsConfigured } from "../telemetry/telemetry";

export function useReducedMotion() {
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
  /** Starts a CLI agent inside Trama, in the project folder, with this prompt. */
  onRunInTrama: (app: AppId, prompt: string) => Promise<void>;
  /** The first MCP call arrived: onboarding is over. */
  onDone: () => void;
}

type Choice = "chat" | "cli" | null;

/** Typewriter line under the cluster: Trama says what it is doing. */
export function Say({ text }: { text: string }) {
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

interface Point {
  x: number;
  y: number;
}

interface Geo {
  w: number;
  h: number;
  trama: Point;
  cards: Point[];
}

function offsetIn(el: HTMLElement, root: HTMLElement): Point {
  let x = 0;
  let y = 0;
  let e: HTMLElement | null = el;
  while (e && e !== root) {
    x += e.offsetLeft;
    y += e.offsetTop;
    e = e.offsetParent as HTMLElement | null;
  }
  return { x, y };
}

function curve(a: Point, b: Point) {
  const dx = (b.x - a.x) * 0.45;
  return `M${a.x} ${a.y} C ${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x} ${b.y}`;
}

/** Slight 3D tilt toward the pointer; written to CSS variables so React does not re-render. */
function tilt(reduced: boolean) {
  if (reduced) return {};
  return {
    onPointerMove: (e: React.PointerEvent<HTMLElement>) => {
      const el = e.currentTarget;
      const r = el.getBoundingClientRect();
      const nx = (e.clientX - r.left) / r.width - 0.5;
      const ny = (e.clientY - r.top) / r.height - 0.5;
      el.style.setProperty("--rx", `${(-ny * 4).toFixed(2)}deg`);
      el.style.setProperty("--ry", `${(nx * 5).toFixed(2)}deg`);
    },
    onPointerLeave: (e: React.PointerEvent<HTMLElement>) => {
      e.currentTarget.style.setProperty("--rx", "0deg");
      e.currentTarget.style.setProperty("--ry", "0deg");
    },
  };
}

export function Onboarding({ apps, activity, board, pending, onDismiss, onWithoutAi, onDone, onRunInTrama }: Props) {
  const snap = useSyncExternalStore(apps.subscribe, apps.get);
  const act = useSyncExternalStore(activity.subscribe, activity.get);
  const startedAt = useMemo(() => Date.now(), []);
  const [choice, setChoice] = useState<Choice>(null);
  const [listening, setListening] = useState(false);
  const [restarted, setRestarted] = useState(false);
  const [copied, setCopied] = useState(false);
  const [pick, setPick] = useState<Partial<Record<ProviderId, AppId>>>({});
  const root = useRef<HTMLDivElement>(null);
  const mapRef = useRef<HTMLDivElement>(null);
  const tramaRef = useRef<HTMLDivElement>(null);
  const cardEls = useRef<(HTMLDivElement | null)[]>([]);
  const mark = useRef<LiveMarkHandle>(null);
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    if (!snap.status && !snap.detecting) void apps.detect();
  }, [apps, snap.status, snap.detecting]);

  const reduced = useReducedMotion();
  useEffect(() => {
    if (!act || act.at <= startedAt || leaving) return;
    setLeaving(true);
    const id = window.setTimeout(onDone, reduced ? 0 : MOTION.foldMs + 3 * MOTION.stagger);
    return () => clearTimeout(id);
  }, [act, startedAt, onDone, leaving, reduced]);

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
  const [geo, setGeo] = useState<Geo | null>(null);
  const measure = useCallback(() => {
    const map = mapRef.current;
    const trama = tramaRef.current;
    if (!map || !trama) return;
    const t = offsetIn(trama, map);
    const cards = cardEls.current.slice(0, rows).map((el) => {
      if (!el) return { x: 0, y: 0 };
      const o = offsetIn(el, map);
      return { x: o.x, y: o.y + el.offsetHeight / 2 };
    });
    const next = { w: map.offsetWidth, h: map.offsetHeight, trama: { x: t.x + trama.offsetWidth, y: t.y + trama.offsetHeight / 2 }, cards };
    setGeo((g) => (g && JSON.stringify(g) === JSON.stringify(next) ? g : next));
  }, [rows]);
  useLayoutEffect(measure);
  useEffect(() => {
    const ro = new ResizeObserver(measure);
    if (mapRef.current) ro.observe(mapRef.current);
    for (const el of cardEls.current.slice(0, rows)) if (el) ro.observe(el);
    return () => ro.disconnect();
  }, [measure, rows, phase]);

  const primaryIndex = phase === "choose" ? 0 : Math.max(0, shownApps.findIndex((a) => a.id === target.id));
  const roaming = !reduced && !leaving && (phase === "connect" || phase === "choose" || phase === "scan") && rows > 0;
  const [hot, setHot] = useState(-1);
  const [hover, setHover] = useState(-1);
  useEffect(() => {
    if (!roaming || hover >= 0) {
      setHot(-1);
      return;
    }
    let i = 0;
    let timer = 0;
    const step = () => {
      setHot(i);
      const dwell = i === primaryIndex ? MOTION.dwellPrimary : MOTION.dwell;
      i = (i + 1) % rows;
      timer = window.setTimeout(step, dwell);
    };
    timer = window.setTimeout(step, rows * MOTION.stagger + MOTION.springMs + MOTION.penMs);
    return () => clearTimeout(timer);
  }, [roaming, rows, primaryIndex, hover]);
  const focus = hover >= 0 ? hover : hot;

  const linkedIds = shownApps.filter((a) => connected(status(a.id))).map((a) => a.id).join(",");
  const seen = useRef<Set<string> | null>(null);
  const [bursts, setBursts] = useState<Record<string, number>>({});
  const [glance, setGlance] = useState(-1);
  useEffect(() => {
    const now = new Set(linkedIds ? linkedIds.split(",") : []);
    const before = seen.current;
    seen.current = now;
    if (!before || reduced) return;
    const fresh = [...now].filter((id) => !before.has(id));
    if (!fresh.length) return;
    const at = Date.now();
    setBursts((b) => ({ ...b, ...Object.fromEntries(fresh.map((id) => [id, at])) }));
    setGlance(shownApps.findIndex((a) => a.id === fresh[0]));
    const bounce = window.setTimeout(() => mark.current?.bounce(), MOTION.sparkMs);
    const settle = window.setTimeout(() => setGlance(-1), MOTION.glanceMs);
    const clear = window.setTimeout(
      () => setBursts((b) => Object.fromEntries(Object.entries(b).filter(([, t]) => t !== at))),
      MOTION.sparkMs + MOTION.burstMs + 600,
    );
    return () => [bounce, settle, clear].forEach(clearTimeout);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkedIds, reduced]);

  const linkedIndex = shownApps.findIndex((a) => connected(status(a.id)) && a.id === target.id);
  const lookIndex = glance >= 0 ? glance : focus >= 0 ? focus : phase === "listen" || phase === "try" ? linkedIndex : -1;
  useEffect(() => {
    const map = mapRef.current;
    const c = lookIndex >= 0 ? geo?.cards[lookIndex] : undefined;
    if (!map || !c) {
      mark.current?.lookAt(null);
      return;
    }
    const r = map.getBoundingClientRect();
    mark.current?.lookAt({ x: r.left + c.x + 40, y: r.top + c.y });
  }, [lookIndex, geo]);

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
    if (appInfo(target.id).kind === "cli") {
      try {
        await onRunInTrama(target.id, promptFor(line, board));
      } catch {
        setListening(false);
      }
      return;
    }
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
    <div
      className={leaving ? "onboarding leaving" : "onboarding"}
      ref={root}
      role="region"
      aria-label="Conecta tu IA a Trama"
      style={motionVars() as React.CSSProperties}
    >
      <div className="ob-cluster">
        <h2 className="ob-title">
          {phase === "choose" ? "Trama dibuja con tu IA." : phase === "listen" ? "Habla con tu IA. Trama dibuja." : "Trama trabaja con la IA que ya usas."}
        </h2>

        <div ref={mapRef} className={`ob-map phase-${phase}`}>
          {geo && (
            <svg className="ob-links" width={geo.w} height={geo.h} viewBox={`0 0 ${geo.w} ${geo.h}`} aria-hidden="true">
              {geo.cards.map((c, i) => {
                const app = shownApps[i];
                const on = !!app && connected(status(app.id));
                const d = curve(geo.trama, c);
                const burst = app ? bursts[app.id] : undefined;
                const delay = { "--d": `${i * MOTION.stagger + MOTION.springMs * 0.4}ms` } as React.CSSProperties;
                return (
                  <g key={i} className={focus === i ? "ob-wire hot" : "ob-wire"}>
                    <path className="ob-pen" d={d} pathLength={1} style={delay} />
                    <path className="ob-link" d={d} pathLength={1} style={delay} />
                    {on && <path key={burst ?? "on"} className={burst ? "ob-link on snap" : "ob-link on"} d={d} pathLength={1} />}
                    {on && phase === "listen" && <path className="ob-flow" d={d} pathLength={1} />}
                    {focus === i && !on && !reduced && (
                      <circle key={`h${hot}-${hover}`} r="2.6" className="ob-spark">
                        <animateMotion dur={`${MOTION.dwell * 0.7}ms`} fill="freeze" path={d} calcMode="spline" keyPoints="0;1" keyTimes="0;1" keySplines="0.3 0 0.2 1" />
                      </circle>
                    )}
                    {burst && (
                      <circle key={`b${burst}`} r="4.5" className="ob-spark on">
                        <animateMotion dur={`${MOTION.sparkMs}ms`} fill="freeze" path={d} calcMode="spline" keyPoints="1;0" keyTimes="0;1" keySplines="0.5 0 0.2 1" />
                        <animate attributeName="opacity" values="1;1;0" keyTimes="0;0.8;1" dur={`${MOTION.sparkMs + 120}ms`} fill="freeze" />
                      </circle>
                    )}
                  </g>
                );
              })}
            </svg>
          )}

          <div ref={tramaRef} className={phase === "listen" ? "ob-trama listening" : "ob-trama"}>
            <LiveMark ref={mark} size={46} reduced={reduced} />
            <div>
              <div className="ob-card-title">Trama</div>
              <div className="ob-card-sub">{scanning ? "Buscando…" : linked.length ? "MCP conectado" : "MCP listo"}</div>
            </div>
            {phase === "listen" && (
              <span className="ob-live" aria-hidden="true">
                <i />
                <i />
                <i />
                <i />
              </span>
            )}
          </div>

          <div className="ob-apps">
            {phase === "choose" ? (
              <Choices
                apps={apps}
                choice={choice}
                setChoice={setChoice}
                onWithoutAi={onWithoutAi}
                focus={focus}
                setHover={setHover}
                cardRef={(i) => (el) => void (cardEls.current[i] = el)}
                reduced={reduced}
              />
            ) : (
              cards.map(({ app: a, apps: inGroup, id: provider }, i) => (
                <AppCard
                  key={provider}
                  alts={inGroup.filter((x) => x.id !== a.id)}
                  onSwitch={(id) => setPick((p) => ({ ...p, [provider]: id }))}
                  info={a}
                  hot={focus === i}
                  burst={bursts[a.id]}
                  cardRef={(el) => void (cardEls.current[i] = el)}
                  onHover={(on) => setHover(on ? i : -1)}
                  reduced={reduced}
                  s={status(a.id)}
                  primary={a.id === target.id}
                  busy={snap.busy[a.id]}
                  error={snap.error?.id === a.id ? snap.error.message : null}
                  index={i}
                  onConnect={() => apps.connect(a.id)}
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
                  {appInfo(target.id).kind === "chat"
                    ? `Abrir ${target.name} con este mensaje`
                    : appInfo(target.id).kind === "cli"
                      ? `Enviárselo a ${target.name} aquí`
                      : `Copiar para ${target.name}`}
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
          {usageStatsConfigured() && <p className="ob-note">Trama envía estadísticas de uso sin contenido. Puedes apagarlas en Configuración.</p>}
        </div>
      </div>
    </div>
  );
}

interface CardProps {
  info: AppInfo;
  /** The travelling highlight or the pointer is on this card. */
  hot: boolean;
  /** Time the app connected, while its celebration plays. */
  burst?: number;
  cardRef: (el: HTMLDivElement | null) => void;
  onHover: (on: boolean) => void;
  reduced: boolean;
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

function AppCard({ info, hot, burst, cardRef, onHover, reduced, alts, onSwitch, s, primary, busy, error, index, onConnect, onPick, apps }: CardProps) {
  const on = connected(s);
  const t = tilt(reduced);
  return (
    <div
      ref={cardRef}
      className={`ob-app${primary ? " primary" : ""}${on ? " on" : ""}${busy === "connect" ? " connecting" : ""}${hot ? " hot" : ""}${burst ? " arrived" : ""}`}
      style={{ animationDelay: `${index * MOTION.stagger}ms` }}
      onPointerEnter={() => onHover(true)}
      onPointerMove={t.onPointerMove}
      onPointerLeave={(e) => {
        onHover(false);
        t.onPointerLeave?.(e);
      }}
      onFocus={() => onHover(true)}
      onBlur={() => onHover(false)}
    >
      <span className="ob-logo" key={s?.installed ? "in" : "out"} style={{ animationDelay: `${index * MOTION.stagger + MOTION.popDelay}ms` }}>
        {burst && (
          <span className="ob-burst-at" key={burst}>
            <InkBurst />
          </span>
        )}
        <AppMark id={info.id} size={36} dim={!!s && !s.installed} />
      </span>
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
          className={`${primary ? "primary" : "secondary small"} ob-connect${busy === "connect" ? " busy" : ""}`}
          data-primary={primary ? "" : undefined}
          disabled={!!busy}
          aria-label={busy === "connect" ? "Conectando" : undefined}
          onClick={onConnect}
        >
          <span className="ob-connect-label">Conectar</span>
          <span className="ob-spinner" aria-hidden="true" />
        </button>
      )}
      {on && !primary && (
        <button className="link" onClick={onPick}>
          Usar esta
        </button>
      )}
      {on && primary && (
        <svg className="ob-check" width="26" height="26" viewBox="0 0 26 26" role="img" aria-label="Conectado">
          <circle cx="13" cy="13" r="13" />
          <path d="M7.5 13.4 11.2 17 18.5 9.4" pathLength={1} />
        </svg>
      )}
    </div>
  );
}

function Choices({
  apps,
  choice,
  setChoice,
  onWithoutAi,
  focus,
  setHover,
  cardRef,
  reduced,
}: {
  apps: AiApps;
  choice: Choice;
  setChoice: (c: Choice) => void;
  onWithoutAi: () => void;
  focus: number;
  setHover: (i: number) => void;
  cardRef: (i: number) => (el: HTMLDivElement | null) => void;
  reduced: boolean;
}) {
  const t = tilt(reduced);
  const card = (i: number) => ({
    ref: cardRef(i),
    style: { animationDelay: `${i * MOTION.stagger}ms` },
    onPointerEnter: () => setHover(i),
    onPointerMove: t.onPointerMove,
    onPointerLeave: (e: React.PointerEvent<HTMLElement>) => {
      setHover(-1);
      t.onPointerLeave?.(e);
    },
    onFocus: () => setHover(i),
    onBlur: () => setHover(-1),
  });
  const desktop = appInfo("claude-desktop");
  const cli = appInfo("claude-code");
  const waitForAny = () => apps.watch((s) => !!s.status?.some((x) => x.installed));
  return (
    <>
      <div className={`ob-app primary${choice === "cli" ? " chosen" : ""}${focus === 0 ? " hot" : ""}`} {...card(0)}>
        <span className="ob-logo" style={{ animationDelay: `${MOTION.popDelay}ms` }}>
          <AppMark id="claude-code" size={36} dim />
        </span>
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
      <div className={`ob-app${choice === "chat" ? " chosen" : ""}${focus === 1 ? " hot" : ""}`} {...card(1)}>
        <span className="ob-logo" style={{ animationDelay: `${MOTION.stagger + MOTION.popDelay}ms` }}>
          <AppMark id="claude-desktop" size={36} dim />
        </span>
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
      <div className={`ob-app quiet${focus === 2 ? " hot" : ""}`} {...card(2)}>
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

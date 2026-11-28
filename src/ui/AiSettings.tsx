import { useEffect, useState, useSyncExternalStore } from "react";
import type { AiConnections } from "../ai/connections";
import { detectClaudeApps, type ClaudeApps } from "../ai/providers/claude";
import { PROVIDERS } from "../ai/registry";
import type { ConnState, Kind, Provider } from "../ai/types";
import { isDesktop } from "../storage/storage";

const STORE_PLACE = isDesktop() ? "en el llavero del sistema" : "solo en esta pestaña (versión de navegador)";

export function AiSettings({ ai }: { ai: AiConnections }) {
  const snap = useSyncExternalStore(ai.subscribe, ai.getSnapshot);
  return (
    <div className="ai-list">
      <p className="ai-intro">
        Conecta tu proveedor de IA. <b>Suscripción</b> usa tu plan actual; <b>API</b> usa una clave con pago por uso.
      </p>
      {PROVIDERS.map((p) => (
        <ProviderCard key={p.id} p={p} ai={ai} active={snap.active} />
      ))}
    </div>
  );
}

interface CardProps {
  p: Provider;
  ai: AiConnections;
  active: { provider: string; kind: Kind } | null;
}

function ProviderCard({ p, ai, active }: CardProps) {
  return (
    <section className="ai-card" aria-label={p.name}>
      <h3>{p.name}</h3>
      <div className="ai-row">
        <span className="ai-kind">Suscripción</span>
        <div className="ai-body">
          <SubscriptionRow p={p} ai={ai} active={active} />
        </div>
      </div>
      <div className="ai-row">
        <span className="ai-kind">API</span>
        <div className="ai-body">
          {p.kinds.includes("api") ? (
            <ApiRow p={p} ai={ai} active={active} />
          ) : (
            <p className="ai-muted">{p.apiNote}</p>
          )}
        </div>
      </div>
    </section>
  );
}

function ActiveToggle({ p, kind, ai, active }: CardProps & { kind: Kind }) {
  const on = active?.provider === p.id && active.kind === kind;
  return on ? (
    <span className="ai-pill">Activa</span>
  ) : (
    <button className="link" onClick={() => ai.setActive({ provider: p.id, kind })}>
      Usar como activa
    </button>
  );
}

function Connected({ p, kind, ai, active, s }: CardProps & { kind: Kind; s: Extract<ConnState, { status: "connected" }> }) {
  return (
    <div className="ai-line">
      <span className="ai-ok" aria-hidden="true" />
      <span className="ai-text">
        {kind === "api" ? "Clave guardada" : "Conectada"}
        {s.account && <> · {s.account}</>}
        {kind === "subscription" && s.plan && <> · {s.plan}</>}
      </span>
      <ActiveToggle p={p} kind={kind} ai={ai} active={active} />
      <button className="link" onClick={() => ai.disconnect(p.id, kind)}>
        Desconectar
      </button>
    </div>
  );
}

function SubscriptionRow({ p, ai, active }: CardProps) {
  const sub = p.subscription;
  const s = useSyncExternalStore(ai.subscribe, () => ai.state(p.id, "subscription"));

  if (sub.mode === "local-app") return <ClaudeLocalApps />;
  if (sub.mode === "none") {
    return (
      <>
        <p className="ai-strong">No disponible para apps de terceros</p>
        <p className="ai-muted">{sub.reason}</p>
      </>
    );
  }
  if (!sub.configured) {
    return (
      <>
        <p className="ai-strong">No configurado en esta compilación</p>
        <p className="ai-muted">{sub.requirement}</p>
      </>
    );
  }
  if (s.status === "connected") return <Connected p={p} kind="subscription" ai={ai} active={active} s={s} />;
  if (s.status === "connecting") {
    return (
      <div className="ai-line">
        <span className="dot busy" />
        <span className="ai-text">
          Continúa en el navegador
          {s.userCode && (
            <>
              {" "}
              · código <kbd className="ai-code">{s.userCode}</kbd>
            </>
          )}
        </span>
        <button className="link" onClick={() => ai.cancel(p.id, "subscription")}>
          Cancelar
        </button>
      </div>
    );
  }
  return (
    <>
      {s.status === "error" && (
        <p className="ai-error" role="alert">
          {s.message}
        </p>
      )}
      <button className="secondary small" onClick={() => ai.connectSubscription(p.id)}>
        {s.status === "error" ? "Reintentar" : "Iniciar sesión"}
      </button>
    </>
  );
}

type Check =
  | { step: "idle" }
  | { step: "checking" }
  | { step: "valid"; models: number }
  | { step: "invalid"; message: string };

function ApiRow({ p, ai, active }: CardProps) {
  const s = useSyncExternalStore(ai.subscribe, () => ai.state(p.id, "api"));
  const [key, setKey] = useState("");
  const [check, setCheck] = useState<Check>({ step: "idle" });

  if (s.status === "connected") return <Connected p={p} kind="api" ai={ai} active={active} s={s} />;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setCheck({ step: "checking" });
    try {
      const { models } = await ai.validateKey(p.id, key);
      setCheck({ step: "valid", models });
    } catch (err) {
      setCheck({ step: "invalid", message: err instanceof Error ? err.message : String(err) });
    }
  };

  const confirm = async () => {
    await ai.saveKey(p.id, key);
    setKey("");
    setCheck({ step: "idle" });
  };

  return (
    <>
      {s.status === "error" && (
        <p className="ai-error" role="alert">
          {s.message}
        </p>
      )}
      <form className="ai-key" onSubmit={submit}>
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          aria-label={`Clave de API de ${p.name}`}
          placeholder={p.keyHint}
          value={key}
          onChange={(e) => {
            setKey(e.target.value);
            setCheck({ step: "idle" });
          }}
        />
        <button className="secondary small" disabled={!key.trim() || check.step === "checking"}>
          {check.step === "checking" ? "Comprobando…" : "Guardar"}
        </button>
      </form>
      {check.step === "invalid" && (
        <p className="ai-error" role="alert">
          {check.message}
        </p>
      )}
      {check.step === "valid" && (
        <div className="ai-confirm" role="status">
          <span>
            Clave válida · {check.models} {check.models === 1 ? "modelo disponible" : "modelos disponibles"}. ¿Guardarla{" "}
            {STORE_PLACE}?
          </span>
          <span className="confirm-actions">
            <button className="danger" onClick={confirm}>
              Confirmar
            </button>
            <button className="link" onClick={() => setCheck({ step: "idle" })}>
              Cancelar
            </button>
          </span>
        </div>
      )}
    </>
  );
}

function ClaudeLocalApps() {
  const [apps, setApps] = useState<ClaudeApps | "loading" | "error">("loading");
  const desktop = isDesktop();

  const detect = () => {
    setApps("loading");
    detectClaudeApps().then(setApps, () => setApps("error"));
  };
  useEffect(() => {
    if (desktop) detect();
  }, [desktop]);

  if (!desktop) {
    return (
      <>
        <p className="ai-strong">Mediante la app de Claude</p>
        <p className="ai-muted">La detección de Claude Code y Claude Desktop solo está en la app de escritorio.</p>
      </>
    );
  }

  const code = apps !== "loading" && apps !== "error" ? apps.code : null;
  return (
    <>
      <p className="ai-strong">Mediante la app de Claude que ya tienes</p>
      {apps === "loading" && <p className="ai-muted">Buscando Claude Code y Claude Desktop…</p>}
      {apps === "error" && <p className="ai-error">No se pudo comprobar este equipo.</p>}
      {apps !== "loading" && apps !== "error" && (
        <ul className="ai-detect">
          <li>
            <span className={code ? "ai-ok" : "ai-no"} aria-hidden="true" />
            Claude Code:{" "}
            {!code
              ? "no instalado"
              : code.loggedIn
                ? `sesión iniciada${code.subscription ? ` (${code.subscription})` : ""}${code.email ? ` · ${code.email}` : ""}`
                : "instalado, sin sesión"}
            {code?.version && <span className="ai-muted"> · {code.version}</span>}
          </li>
          <li>
            <span className={apps.desktop ? "ai-ok" : "ai-no"} aria-hidden="true" />
            Claude Desktop: {apps.desktop ? "instalado" : "no instalado"}
          </li>
        </ul>
      )}
      <p className="ai-muted">
        La conexión se completa cuando esté disponible el MCP de Trama; entonces Claude usará Trama desde tu plan.
      </p>
      <button className="link" onClick={detect} disabled={apps === "loading"}>
        Volver a comprobar
      </button>
    </>
  );
}

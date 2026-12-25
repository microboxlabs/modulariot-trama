import { useEffect, useState } from "react";
import type { AiApps } from "../ai/apps";
import type { Auth } from "../auth/useAuth";
import { BRAND } from "../brand";
import { isDesktop } from "../storage/storage";
import { AiSettings } from "./AiSettings";
import { Connections, PlugIcon, type ConnectionTarget, type NewConnectionTarget } from "./Connections";
import { ContrastIcon, GaugeIcon, InfoIcon, ServerIcon, SparkIcon, UserIcon } from "./icons";
import { PlanScreen, type PlanScreenProps } from "./PlanScreen";
import { Islands, type IslandsProps } from "./islands/Islands";
import { readAppearance, setAppearance, type Appearance } from "../theme";
import { LynxWordmark, TramaMark } from "./Logo";
import { Modal } from "./Modal";
import { setUsageEnabled, usageEnabled } from "../platform/usage";
import { browserStorage } from "../sharing/organizations";
import { telemetry, usageStatsConfigured } from "../telemetry/telemetry";
import { openExternal } from "./external";

export type SettingsSection = "cuenta" | "plan" | "ia" | "conexiones" | "islas" | "apariencia" | "acerca";

const SECTIONS: { id: SettingsSection; label: string; icon: () => React.JSX.Element }[] = [
  { id: "cuenta", label: "Cuenta", icon: UserIcon },
  { id: "plan", label: "Tu plan", icon: GaugeIcon },
  { id: "ia", label: "IA", icon: SparkIcon },
  { id: "conexiones", label: "Conexiones", icon: PlugIcon },
  { id: "islas", label: "Islas", icon: ServerIcon },
  { id: "apariencia", label: "Apariencia", icon: ContrastIcon },
  { id: "acerca", label: "Acerca de", icon: InfoIcon },
];

interface Props {
  auth: Auth;
  apps: AiApps;
  onAiReset: () => void;
  initial: SettingsSection;
  onClose: () => void;
  /** Present when the build has a platform and someone is signed in. */
  plan?: PlanScreenProps;
  /** Opens Conexiones on this connection, or on the form for a new one. */
  connection?: ConnectionTarget | NewConnectionTarget | null;
  /** Present when the build has a platform and an organization is active. */
  islands?: IslandsProps;
}

export function Settings({ auth, apps, onAiReset, initial, onClose, plan, connection, islands }: Readonly<Props>) {
  const sections = SECTIONS.filter((s) => (s.id !== "plan" || plan) && (s.id !== "islas" || islands));
  const [chosen, setChosen] = useState(initial);
  useEffect(() => {
    if (connection) setChosen("conexiones");
  }, [connection]);
  const section = sections.some((s) => s.id === chosen) ? chosen : "cuenta";
  const title = sections.find((s) => s.id === section)?.label ?? "";

  return (
    <Modal label="Configuración" className="settings" onClose={onClose}>
      <nav className="settings-nav" aria-label="Secciones">
        <div className="settings-heading">Configuración</div>
        {sections.map((s) => (
          <button
            key={s.id}
            className={s.id === section ? "settings-tab on" : "settings-tab"}
            aria-current={s.id === section ? "page" : undefined}
            data-autofocus={s.id === section ? "" : undefined}
            onClick={() => setChosen(s.id)}
          >
            <s.icon />
            {s.label}
          </button>
        ))}
      </nav>
      <section className="settings-body" aria-label={title}>
        {section !== "conexiones" && section !== "islas" && <h2>{title}</h2>}
        {section === "cuenta" && <AccountSection auth={auth} />}
        {section === "cuenta" && usageStatsConfigured() && <UsageSwitch />}
        {section === "plan" && plan && <PlanScreen {...plan} />}
        {section === "ia" && <AiSettings apps={apps} onReset={onAiReset} />}
        {section === "conexiones" && <Connections onSignIn={auth.configured ? () => void auth.signIn() : undefined} target={connection} />}
        {section === "islas" && islands && <Islands key={islands.organization} {...islands} />}
        {section === "apariencia" && <AppearancePicker />}
        {section === "acerca" && (
          <div className="about">
            <TramaMark size={56} />
            <div>
              <div className="about-name">
                <LynxWordmark height={15} /> <span>{BRAND.product}</span>
              </div>
              <dl className="fields">
                <dt>Versión</dt>
                <dd>{__APP_VERSION__}</dd>
                <dt>Entorno</dt>
                <dd>{isDesktop() ? "Aplicación de escritorio" : "Navegador (desarrollo)"}</dd>
                <SessionStoreRow />
              </dl>
            </div>
          </div>
        )}
      </section>
    </Modal>
  );
}

function AccountSection({ auth }: { auth: Auth }) {
  const { state, baseUrl, configured } = auth;
  const server = baseUrl ?? "Sin configurar (MIOT_BASE_URL)";
  if (state.status !== "signedIn") {
    return (
      <>
        <dl className="fields">
          <dt>Sesión</dt>
          <dd>{state.status === "pending" ? "Esperando el navegador" : "No has iniciado sesión"}</dd>
          <dt>Servidor</dt>
          <dd className="mono">{server}</dd>
        </dl>
        {state.status !== "pending" && (
          <div className="account-actions">
            <button className="signin inline" disabled={!configured} onClick={auth.signIn}>
              Iniciar sesión
            </button>
          </div>
        )}
      </>
    );
  }
  const { name, email, organization } = state.identity;
  return (
    <>
      <dl className="fields">
        <dt>Nombre</dt>
        <dd>{name}</dd>
        <dt>Correo</dt>
        <dd>{email ?? "—"}</dd>
        <dt>Organización</dt>
        <dd>{organization ?? "—"}</dd>
        <dt>Servidor</dt>
        <dd className="mono">{server}</dd>
      </dl>
      <button className="secondary" onClick={auth.signOut}>
        Cerrar sesión
      </button>
    </>
  );
}

const TELEMETRY_PAGE = "https://trama.modulariot.com/telemetry.html";

function UsageSwitch() {
  const [on, setOn] = useState(() => usageEnabled(browserStorage));
  return (
    <label className="usage-switch">
      <input type="checkbox" role="switch" checked={on} onChange={(e) => {
        setUsageEnabled(browserStorage, e.target.checked);
        if (!e.target.checked) telemetry.clear();
        setOn(e.target.checked);
      }} />
      <span>
        {"Compartir estadísticas de uso"}
        <span className="usage-switch-hint">
          Envía cantidades y eventos de uso, como que se probó una conexión o se publicó una pizarra; nunca su contenido.{" "}
          <a href={TELEMETRY_PAGE} onClick={(e) => {
            e.preventDefault();
            openExternal(TELEMETRY_PAGE);
          }}>Qué se envía</a>
        </span>
      </span>
    </label>
  );
}

function SessionStoreRow() {
  const [kind, setKind] = useState<string | null>(null);
  useEffect(() => {
    if (!isDesktop()) return;
    import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke<string>("secret_store_kind"))
      .then(setKind, () => {});
  }, []);
  if (!kind) return null;
  return (
    <>
      <dt>Sesión</dt>
      <dd>{kind === "file" ? "Compilación de desarrollo: sesión guardada en archivo local" : "Llavero del sistema"}</dd>
    </>
  );
}

const APPEARANCES: [Appearance, string][] = [
  ["system", "Sistema"],
  ["day", "Día"],
  ["night", "Noche"],
];

function AppearancePicker() {
  const [value, setValue] = useState<Appearance>(readAppearance);
  return (
    <div className="segmented" role="radiogroup" aria-label="Tema">
      {APPEARANCES.map(([id, label]) => (
        <button
          key={id}
          role="radio"
          aria-checked={value === id}
          className={value === id ? "on" : ""}
          onClick={() => {
            setValue(id);
            setAppearance(document.documentElement, id);
          }}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

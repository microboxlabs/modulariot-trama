import { useMemo, useState } from "react";
import type { PlatformClient } from "../platform/client";
import { planApi } from "../platform/plan";
import type { Destination } from "./access";
import { ChoosePlan } from "./ChoosePlan";
import type { EntryControl } from "./entry";
import { NameOrganization } from "./NameOrganization";
import { AccessFrame } from "./SignInScreen";

export const PREPARING = "Preparando tu espacio…";

export function Preparing() {
  return (
    <AccessFrame label={PREPARING}>
      <output className="access-pending"><span className="dot busy" />{PREPARING}</output>
    </AccessFrame>
  );
}

/** A member of an organisation without a plan, who owns none. */
export function AskOwner({ name, onCreate, onSignOut }: Readonly<{ name: string; onCreate: () => void; onSignOut: () => void }>) {
  return (
    <AccessFrame label="Sin plan activo">
      <h1>{name} no tiene un plan activo</h1>
      <p className="dialog-description">Pídele a quien administra {name} que contrate un plan, o crea tu propia organización.</p>
      <div className="dialog-actions">
        <button type="button" className="signin" onClick={onCreate}>Crear mi organización</button>
      </div>
      <div className="signin-links">
        <button type="button" className="link" onClick={onSignOut}>Cerrar sesión</button>
      </div>
    </AccessFrame>
  );
}

export function CreateOrganization({ onCreate, onBack, onSignOut }: Readonly<{
  onCreate: (input: { slug: string; name: string }) => Promise<void>;
  onBack?: () => void;
  onSignOut: () => void;
}>) {
  const [naming, setNaming] = useState(true);
  return (
    <AccessFrame label="Crea tu organización">
      <h1>Crea tu organización</h1>
      <p className="dialog-description">Tus pizarras y las de tu equipo quedarán en ella. Después eliges su plan.</p>
      <div className="dialog-actions">
        <button type="button" className="signin" onClick={() => setNaming(true)}>Crear organización</button>
      </div>
      <div className="signin-links">
        {onBack && <button type="button" className="link" onClick={onBack}>Volver</button>}
        <button type="button" className="link" onClick={onSignOut}>Cerrar sesión</button>
      </div>
      {naming && <NameOrganization onCreate={onCreate} onClose={() => setNaming(false)} />}
    </AccessFrame>
  );
}

/** The screen the entry decision chose before the app. */
export function EntryScreen({ gate, entry, client, onSignOut }: Readonly<{
  gate: Exclude<Destination, "app">;
  entry: EntryControl;
  client: PlatformClient;
  onSignOut: () => void;
}>) {
  const decided = entry.state && entry.state !== "preparing" ? entry.state : null;
  const active = decided?.organization ?? null;
  const api = useMemo(() => (active ? planApi(client, active) : null), [client, active]);
  if (gate === "createOrganization" || !active || !api) {
    return <CreateOrganization onCreate={entry.create} onBack={entry.organizations.length ? entry.stopCreating : undefined} onSignOut={onSignOut} />;
  }
  if (gate === "askOwner") {
    const name = entry.organizations.find((o) => o.slug === active)?.name ?? active;
    return <AskOwner name={name} onCreate={entry.startCreating} onSignOut={onSignOut} />;
  }
  return (
    <div className="plan-gate">
      <ChoosePlan key={active} api={api} organizations={entry.organizations} active={active} onSwitch={entry.switchTo} switching={entry.switching} owned={entry.owned} trialEnd={decided?.trial} onPlan={entry.choosePlan} onSignOut={onSignOut} />
    </div>
  );
}

import { useAuth } from "../auth/useAuth";

function initials(name: string) {
  const parts = name.replace(/@.*/, "").split(/[\s._-]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "")).toUpperCase() || "?";
}

export function Account() {
  const { state, configured, signIn, cancel, signOut } = useAuth();

  if (state.status === "signedIn") {
    const { name, email, organization } = state.identity;
    return (
      <div className="side-foot account" title={email}>
        <span className="avatar">{initials(name)}</span>
        <span className="who">
          <span className="who-name">{name}</span>
          <span className="who-org">{organization ?? "ModularIoT"}</span>
        </span>
        <button className="link" onClick={signOut}>
          Cerrar sesión
        </button>
      </div>
    );
  }

  if (state.status === "pending") {
    return (
      <div className="side-foot">
        <span className="dot busy" />
        <span className="foot-text">Continúa en el navegador</span>
        <button className="link" onClick={cancel}>
          Cancelar
        </button>
      </div>
    );
  }

  const note = state.status === "signedOut" ? state.note : undefined;
  return (
    <div className="side-foot signed-out">
      {note && (
        <div className="foot-note" role="status">
          {note}
        </div>
      )}
      <div className="foot-row">
        <span className="dot" />
        <span className="foot-text">Sin sesión · pizarras en este equipo</span>
      </div>
      <button
        className="signin"
        disabled={!configured || state.status === "loading"}
        title={configured ? undefined : "Configura MIOT_BASE_URL para iniciar sesión"}
        onClick={signIn}
      >
        Iniciar sesión
      </button>
    </div>
  );
}

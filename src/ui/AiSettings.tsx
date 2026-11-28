import { useEffect, useState } from "react";
import { detectClaudeApps, type ClaudeApps } from "../ai/apps";
import { isDesktop } from "../storage/storage";

export function AiSettings() {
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
    return <p className="ai-muted">La detección de apps de IA solo está en la app de escritorio.</p>;
  }

  const code = apps !== "loading" && apps !== "error" ? apps.code : null;
  return (
    <div className="ai-list">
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
      <button className="link" onClick={detect} disabled={apps === "loading"}>
        Volver a comprobar
      </button>
    </div>
  );
}

import { useEffect, useState, useSyncExternalStore } from "react";
import { configuredServer } from "../sharing/api";
import type { Updater } from "../update/updater";
import { openExternal } from "./external";
import { Modal } from "./Modal";
import { NotesBody } from "./ReleaseNotes";

interface Props {
  updater: Updater;
  /** Why updating now would interrupt work, or null. */
  blocker: () => string | null;
  /** Saves open boards; false when a save failed. */
  save: () => Promise<boolean>;
  open?: (url: string) => void;
  site?: string | null;
}

const percent = (received: number, total: number | null) =>
  total ? ` ${Math.min(100, Math.round((received / total) * 100))} %` : "";

/** A small card at the top right while an update is found, downloading or a manual check answers. */
export function UpdatePrompt({ updater, blocker, save, open = openExternal, site = configuredServer() }: Readonly<Props>) {
  const state = useSyncExternalStore(updater.subscribe, updater.get);
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    if (state.status !== "current") return;
    const timer = window.setTimeout(() => updater.dismiss(), 4000);
    return () => window.clearTimeout(timer);
  }, [state, updater]);

  if (state.status === "idle" || (state.status === "checking" && !state.manual)) return null;

  const blocked = confirming ? blocker() : null;
  return (
    <>
      <output className="update-card">
        {state.status === "checking" && <span>Buscando actualizaciones…</span>}
        {state.status === "current" && <span>Tienes la versión más reciente ({__APP_VERSION__}).</span>}
        {state.status === "error" && (
          <>
            <span>No se pudo actualizar Trama: {state.message}</span>
            <button className="link" onClick={() => updater.dismiss()}>Cerrar</button>
          </>
        )}
        {state.status === "available" && (
          <>
            <span>Trama {state.update.version} está disponible.</span>
            <button className="secondary small" onClick={() => setConfirming(true)}>Ver y actualizar</button>
            <button className="link" onClick={() => updater.dismiss()}>Más tarde</button>
          </>
        )}
        {state.status === "download" && (
          <>
            <span>Hay una versión nueva de Trama. Se instala desde la página de descargas.</span>
            {site && <button className="secondary small" onClick={() => open(`${site}/download.html`)}>Descargar</button>}
            <button className="link" onClick={() => updater.dismiss()}>Más tarde</button>
          </>
        )}
        {state.status === "installing" && (
          <span>Descargando Trama {state.update.version}…{percent(state.received, state.total)}</span>
        )}
      </output>
      {confirming && state.status === "available" && (
        <Modal
          label={`Actualizar a Trama ${state.update.version}`}
          className="update-confirm"
          description={blocked ?? "Trama guarda tus pizarras, descarga la versión nueva, comprueba su firma y se reinicia."}
          onClose={() => setConfirming(false)}
          action={{
            label: "Actualizar y reiniciar",
            disabled: !!blocked,
            run: async () => {
              const reason = blocker();
              if (reason) throw new Error(reason);
              if (!await save()) throw new Error("No se pudieron guardar las pizarras. Inténtalo de nuevo.");
              void updater.install();
            },
          }}
        >
          {state.update.notes && <NotesBody markdown={state.update.notes} />}
        </Modal>
      )}
    </>
  );
}

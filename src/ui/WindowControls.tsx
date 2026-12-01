import { useEffect, useState } from "react";

/** The Windows build has no native title bar, so the app's own bar draws the window buttons. */
export const WINDOWS_CHROME = typeof navigator !== "undefined" && /^Win/.test(navigator.platform) && "__TAURI_INTERNALS__" in window;

const currentWindow = async () => (await import("@tauri-apps/api/window")).getCurrentWindow();

export function WindowControls() {
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let gone = false;
    void currentWindow().then(async (w) => {
      const sync = () => void w.isMaximized().then((m) => { if (!gone) setMaximized(m); });
      sync();
      const off = await w.onResized(sync);
      if (gone) off(); else unlisten = off;
    });
    return () => { gone = true; unlisten?.(); };
  }, []);
  return (
    <div className="window-controls">
      <button type="button" aria-label="Minimizar" title="Minimizar" onClick={() => void currentWindow().then((w) => w.minimize())}>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M0 5h10" stroke="currentColor" /></svg>
      </button>
      <button type="button" aria-label={maximized ? "Restaurar" : "Maximizar"} title={maximized ? "Restaurar" : "Maximizar"}
        onClick={() => void currentWindow().then((w) => w.toggleMaximize())}>
        {maximized ? (
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" aria-hidden="true"><path d="M2.5 2.5V.5h7v7h-2" /><rect x=".5" y="2.5" width="7" height="7" /></svg>
        ) : (
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" aria-hidden="true"><rect x=".5" y=".5" width="9" height="9" /></svg>
        )}
      </button>
      <button type="button" className="window-close" aria-label="Cerrar" title="Cerrar" onClick={() => void currentWindow().then((w) => w.close())}>
        <svg width="10" height="10" viewBox="0 0 10 10" stroke="currentColor" aria-hidden="true"><path d="M0 0l10 10M10 0L0 10" /></svg>
      </button>
    </div>
  );
}

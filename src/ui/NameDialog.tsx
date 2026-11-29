import { useState } from "react";
import { Modal } from "./Modal";

export function NameDialog({ kind, onSubmit, onClose }: Readonly<{
  kind: "carpeta" | "proyecto" | "sección";
  onSubmit: (name: string) => void | boolean | Promise<void | boolean>;
  onClose: () => void;
}>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const title = kind === "proyecto" ? "Nuevo proyecto" : `Nueva ${kind}`;
  const label = kind === "proyecto" ? "Nombre del proyecto" : `Nombre de la ${kind}`;
  return (
    <Modal label={title} className="sheet" onClose={() => { if (!busy) onClose(); }}>
      <h2>{title}</h2>
      <form className="project-new" onSubmit={async (event) => {
        event.preventDefault();
        const name = String(new FormData(event.currentTarget).get("name") ?? "").trim();
        if (!name || busy) return;
        setBusy(true);
        setError("");
        try {
          if (await onSubmit(name) !== false) onClose();
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        } finally {
          setBusy(false);
        }
      }}>
        <input name="name" aria-label={label} placeholder={label} data-autofocus="" required />
        {error && <p role="alert">{error}</p>}
        <button className="signin" type="submit" disabled={busy}>Crear {kind}</button>
      </form>
    </Modal>
  );
}

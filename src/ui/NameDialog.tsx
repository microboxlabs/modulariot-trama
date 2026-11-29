import { useState } from "react";
import { Modal } from "./Modal";

export function NameDialog({ kind, onSubmit, onClose }: Readonly<{
  kind: "carpeta" | "proyecto" | "sección";
  onSubmit: (name: string) => void | boolean | Promise<void | boolean>;
  onClose: () => void;
}>) {
  const [name, setName] = useState("");
  const title = kind === "proyecto" ? "Nuevo proyecto" : `Nueva ${kind}`;
  const label = kind === "proyecto" ? "Nombre del proyecto" : `Nombre de la ${kind}`;
  return (
    <Modal label={title} description={kind === "sección" ? "Agrupa carpetas en la barra lateral." : undefined}
      onClose={onClose} action={{ label: `Crear ${kind}`, disabled: !name.trim(), run: () => onSubmit(name.trim()) }}>
      <input className="dialog-input" name="name" aria-label={label} placeholder={label} data-autofocus=""
        value={name} onChange={(event) => setName(event.target.value)} required />
    </Modal>
  );
}

import { useState } from "react";
import { dockerCommand, type Enrollment } from "../../platform/islands";

export function CopyButton({ text, label, done }: Readonly<{ text: string; label: string; done: string }>) {
  const [result, setResult] = useState<{ text: string; ok: boolean } | null>(null);
  const copy = () =>
    navigator.clipboard.writeText(text).then(
      () => setResult({ text, ok: true }),
      () => setResult({ text, ok: false }),
    );
  let caption = label;
  if (result?.text === text) caption = result.ok ? done : "No se pudo copiar";
  return (
    <button type="button" className="secondary small" onClick={() => void copy()}>
      {caption}
    </button>
  );
}

function until(expiresAt: string | null): string {
  const at = expiresAt ? new Date(expiresAt) : null;
  if (!at || Number.isNaN(at.getTime())) return "Sirve una vez.";
  const day = at.toLocaleDateString("es-CL", { day: "numeric", month: "long" });
  return `Sirve una vez y vence el ${day} a las ${at.toLocaleTimeString("es-CL", { hour: "2-digit", minute: "2-digit" })}.`;
}

/** The enrollment token and the docker command that uses it, shown once. */
export function EnrollmentPanel({ name, enrollment, platform, onDone }: Readonly<{ name: string; enrollment: Enrollment; platform: string; onDone: () => void }>) {
  const command = dockerCommand(platform, enrollment.token);
  return (
    <section className="island-panel" aria-label={`Alta de ${name}`}>
      <h3>Instala «{name}»</h3>
      <p className="ai-muted">Ejecuta este comando en un equipo de tu red con Docker. {until(enrollment.expiresAt)} No se vuelve a mostrar.</p>
      <div className="island-copy">
        <pre className="island-command">{command}</pre>
        <CopyButton text={command} label="Copiar comando" done="Comando copiado" />
      </div>
      <h3>Clave de alta</h3>
      <div className="island-copy">
        <code className="island-token">{enrollment.token}</code>
        <CopyButton text={enrollment.token} label="Copiar clave" done="Clave copiada" />
      </div>
      <span className="island-actions">
        <button type="button" className="primary small" onClick={onDone}>
          Listo
        </button>
      </span>
    </section>
  );
}

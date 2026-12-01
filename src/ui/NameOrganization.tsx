import { useState } from "react";
import { nameProblem, slugFromName, slugProblem } from "../platform/organization";
import { Modal } from "./Modal";

export function NameOrganization({ onCreate, onClose }: Readonly<{
  onCreate: (input: { slug: string; name: string }) => Promise<void>;
  onClose: () => void;
}>) {
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [touched, setTouched] = useState({ name: false, slug: false });
  const nameError = nameProblem(name);
  const slugError = slugProblem(slug);
  return (
    <Modal label="Nombra tu organización" description="Tus pizarras y las de tu equipo quedarán en esta organización."
      onClose={onClose} action={{ label: "Crear organización", disabled: !!nameError || !!slugError, run: () => onCreate({ slug, name: name.trim() }) }}>
      <label className="org-field">
        {"Nombre"}
        <input className="dialog-input" name="name" data-autofocus="" value={name} placeholder="Transportes Norte"
          aria-invalid={touched.name && !!nameError}
          onBlur={() => setTouched((t) => ({ ...t, name: true }))}
          onChange={(e) => {
            setName(e.target.value);
            if (!slugEdited) setSlug(slugFromName(e.target.value));
          }} />
      </label>
      {touched.name && nameError && <p className="org-error">{nameError}</p>}
      <label className="org-field">
        {"Identificador"}
        <input className="dialog-input mono" name="slug" value={slug} placeholder="transportes-norte" spellCheck={false} autoCapitalize="off"
          aria-invalid={(touched.slug || slugEdited || !!name) && !!slugError}
          onBlur={() => setTouched((t) => ({ ...t, slug: true }))}
          onChange={(e) => {
            setSlugEdited(true);
            setSlug(e.target.value);
          }} />
      </label>
      {(touched.slug || slugEdited || !!name) && slugError ? <p className="org-error">{slugError}</p> : <p className="org-hint">Minúsculas, números y guiones. Aparece en las direcciones de tu organización.</p>}
    </Modal>
  );
}

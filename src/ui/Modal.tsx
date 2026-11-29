import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { CloseIcon } from "./icons";

interface Props {
  label: string;
  className?: string;
  description?: ReactNode;
  action?: {
    label: string;
    run: () => void | boolean | Promise<void | boolean>;
    disabled?: boolean;
  };
  onClose: () => void;
  children?: ReactNode;
}

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Dialog over the app. Keys stay inside it so the board does not react while it is open. */
export function Modal({ label, className = "", description, action, onClose, children }: Readonly<Props>) {
  const descriptionId = useId();
  const ref = useRef<HTMLDivElement>(null);
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const close = () => { if (!submitting.current) onClose(); };

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const first = ref.current?.querySelector<HTMLElement>("[data-autofocus]") ?? ref.current;
    first?.focus();
    return () => opener?.focus();
  }, []);

  // When focus falls out of the dialog (a focused button unmounts), keys still
  // belong to it: Esc closes and nothing reaches the board.
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (ref.current?.contains(e.target as Node)) return;
      e.stopImmediatePropagation();
      if (e.key === "Escape") closeRef.current();
      else if (e.key === "Tab") {
        e.preventDefault();
        ref.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    } else if (e.key === "Tab" && ref.current) {
      const items = [...ref.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((element) => element.getClientRects().length);
      e.preventDefault();
      if (!items.length) {
        ref.current.focus();
        return;
      }
      const i = items.indexOf(document.activeElement as HTMLElement);
      const next = e.shiftKey ? (i <= 0 ? items.length - 1 : i - 1) : i === items.length - 1 ? 0 : i + 1;
      items[next].focus();
    }
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!action || action.disabled || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      if (await action.run() !== false) onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  return createPortal(
    <div className="overlay" onPointerDown={(e) => e.target === e.currentTarget && close()}>
      <div
        ref={ref}
        className={`dialog ${action ? "sheet dialog-form " : ""}${className}`}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        aria-describedby={description ? descriptionId : undefined}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <button type="button" className="dialog-close icon" aria-label="Cerrar" disabled={busy} onClick={close}>
          <CloseIcon />
        </button>
        {action ? (
          <form onSubmit={submit} aria-busy={busy}>
            <h2>{label}</h2>
            {description && <p className="dialog-description" id={descriptionId}>{description}</p>}
            {children}
            {error && <p className="dialog-error" role="alert">{error}</p>}
            <div className="dialog-actions">
              <button type="button" className="secondary" data-autofocus="" disabled={busy} onClick={close}>Cancelar</button>
              <button type="submit" className="signin" disabled={busy || action.disabled}>{action.label}</button>
            </div>
          </form>
        ) : children}
      </div>
    </div>,
    document.body,
  );
}

import { useEffect, useRef } from "react";

export interface MenuItem {
  label: string;
  run?: (button: HTMLButtonElement) => void;
  aside?: string;
  hint?: string;
  icon?: React.ReactNode;
  shortcut?: string;
  expanded?: boolean;
  checked?: boolean;
  disabled?: boolean;
  /** Keeps the menu open after running, e.g. to show a sub-list. */
  stay?: boolean;
}

export type MenuEntry = MenuItem | "sep" | { heading: string };

interface Props {
  label: string;
  items: MenuEntry[];
  onClose: (refocus: boolean) => void;
  className?: string;
  anchor?: HTMLElement;
  focusOnOpen?: boolean;
  dismissOutside?: boolean;
  onEscape?: () => void;
}

const shortcutLabels: Record<string, string> = { ArrowLeft: "←", ArrowRight: "→", Enter: "↵" };

export const menuNumber = (index: number) => String((index + 1) % 10);

function moveFocus(buttons: HTMLButtonElement[], key: string) {
  const active = document.activeElement;
  const index = active instanceof HTMLButtonElement ? buttons.indexOf(active) : -1;
  const last = buttons.length - 1;
  let next: number;
  switch (key) {
    case "ArrowDown": next = index === last ? 0 : index + 1; break;
    case "ArrowUp": next = index <= 0 ? last : index - 1; break;
    case "Home": next = 0; break;
    case "End": next = last; break;
    default: return false;
  }
  buttons[next]?.focus();
  return true;
}

function runShortcut(event: React.KeyboardEvent, buttons: HTMLButtonElement[]) {
  if (event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing || event.key === "Enter") return;
  const key = event.key.toLowerCase();
  const match = buttons.find((button) => button.getAttribute("aria-keyshortcuts")?.toLowerCase() === key);
  if (!match) return;
  event.preventDefault();
  if (!event.repeat) match.click();
}

/** A popover menu: arrows, Home/End and Escape; closes on outside pointer and returns focus to its trigger. */
export function Menu({ label, items, onClose, className = "", anchor, focusOnOpen = true, dismissOutside = true, onEscape }: Readonly<Props>) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const el = ref.current;
    if (!focusOnOpen || el?.contains(document.activeElement)) return;
    (el?.querySelector<HTMLElement>('[role^="menuitem"][aria-checked="true"]:not(:disabled)') ?? el?.querySelector<HTMLElement>('[role^="menuitem"]:not(:disabled)'))?.focus();
  }, [items, focusOnOpen]);
  useEffect(() => {
    if (!dismissOutside) return;
    const el = ref.current;
    const outside = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!el?.parentElement?.contains(target) && !anchor?.contains(target)) close.current(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [anchor, dismissOutside]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    const buttons = [...(ref.current?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)') ?? [])];
    if (!buttons.length) return;
    if (moveFocus(buttons, e.key)) {
      e.preventDefault();
    } else if (e.key === "Tab") {
      onClose(false);
    } else if (e.key === "Escape") {
      e.preventDefault();
      if (onEscape) onEscape();
      else onClose(true);
    } else if (e.key === "ArrowLeft" && onEscape) {
      e.preventDefault();
      onEscape();
    } else {
      const current = document.activeElement;
      if (e.key === "ArrowRight" && current instanceof HTMLButtonElement && current.getAttribute("aria-haspopup") === "menu") {
        e.preventDefault();
        current.click();
      } else runShortcut(e, buttons);
    }
  };

  const checkable = items.some((x) => typeof x === "object" && "label" in x && x.checked !== undefined);
  return (
    <div ref={ref} className={`menu ${className}`} role="menu" aria-label={label} onKeyDown={onKeyDown}>
      {items.map((x, i) =>
        x === "sep" ? (
          <div key={`sep${i}`} className="menu-sep" role="separator" />
        ) : "heading" in x ? (
          <div key={`h${i}`} className="menu-heading" role="presentation">
            {x.heading}
          </div>
        ) : (
          <button
            key={`${x.label}${i}`}
            role={x.checked === undefined ? "menuitem" : "menuitemradio"}
            aria-checked={x.checked}
            aria-keyshortcuts={x.shortcut}
            aria-haspopup={x.expanded === undefined ? undefined : "menu"}
            aria-expanded={x.expanded}
            className={x.hint ? "menu-row tall" : "menu-row"}
            disabled={x.disabled}
            onClick={(event) => {
              if (!x.stay) onClose(true);
              x.run?.(event.currentTarget);
            }}
          >
            {checkable && (
              <span className="menu-check" aria-hidden="true">
                {x.checked ? "✓" : ""}
              </span>
            )}
            {x.icon}
            <span className="menu-text">
              <span className="menu-label">{x.label}</span>
              {x.hint && <span className="menu-hint">{x.hint}</span>}
            </span>
            {x.aside && <span className="menu-aside">{x.aside}</span>}
            {x.shortcut && <kbd className="menu-key" aria-hidden="true">{shortcutLabels[x.shortcut] ?? x.shortcut}</kbd>}
            {x.expanded !== undefined && <span className="menu-aside" aria-hidden="true">›</span>}
          </button>
        ),
      )}
    </div>
  );
}

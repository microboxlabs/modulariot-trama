import { useEffect, useRef } from "react";

export interface MenuItem {
  label: string;
  run?: () => void;
  aside?: string;
  hint?: string;
  icon?: React.ReactNode;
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
}

/** A popover menu: arrows, Home/End and Escape; closes on outside pointer and returns focus to its trigger. */
export function Menu({ label, items, onClose, className = "", anchor }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const el = ref.current;
    (el?.querySelector<HTMLElement>('[role^="menuitem"][aria-checked="true"]:not(:disabled)') ?? el?.querySelector<HTMLElement>('[role^="menuitem"]:not(:disabled)'))?.focus();
    const outside = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!el?.parentElement?.contains(target) && !anchor?.contains(target)) close.current(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [items, anchor]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    const list = [...(ref.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)') ?? [])];
    const i = list.indexOf(document.activeElement as HTMLElement);
    const go = (n: number) => {
      e.preventDefault();
      list[(n + list.length) % list.length]?.focus();
    };
    if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(list.length - 1);
    else if (e.key === "Escape" || e.key === "Tab") {
      if (e.key === "Escape") e.preventDefault();
      onClose(e.key === "Escape");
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
            className={x.hint ? "menu-row tall" : "menu-row"}
            disabled={x.disabled}
            onClick={() => {
              if (!x.stay) onClose(true);
              x.run?.();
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
          </button>
        ),
      )}
    </div>
  );
}

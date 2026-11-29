import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { BoardQuery } from "../board/document";
import { boardStatus, shownStatus, type LiveClient } from "../live/client";
import { isDesktop } from "../storage/storage";
import { EyeIcon, PencilIcon, ShrinkIcon } from "./icons";

const IDLE_MS = 2200;

async function setWindowFullscreen(on: boolean) {
  if (isDesktop()) {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().setFullscreen(on);
  } else if (on) {
    await document.documentElement.requestFullscreen?.();
  } else if (document.fullscreenElement) {
    await document.exitFullscreen();
  }
}

/**
 * Full screen for the board: the app hides its chrome and the window goes full screen.
 * Leaving the window's full screen any other way (Esc in the browser, the green button) ends it too.
 */
export function useFullscreen(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(false);
  const seen = useRef(false);
  const request = useRef(0);

  const change = useCallback((next: boolean) => {
    const id = ++request.current;
    seen.current = false;
    setOn(next);
    setWindowFullscreen(next).catch((e: unknown) => {
      console.warn("fullscreen", e);
      if (next && id === request.current) setOn(false);
    });
  }, []);

  useEffect(() => {
    if (!on) return;
    const check = (full: boolean) => {
      if (seen.current && !full) setOn(false);
      seen.current = full;
    };
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (e.key !== "Escape" || e.defaultPrevented || el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable) return;
      change(false);
    };
    window.addEventListener("keydown", onKey);
    if (!isDesktop()) {
      const onChange = () => check(!!document.fullscreenElement);
      document.addEventListener("fullscreenchange", onChange);
      return () => {
        window.removeEventListener("keydown", onKey);
        document.removeEventListener("fullscreenchange", onChange);
      };
    }
    let off = () => {};
    let alive = true;
    void import("@tauri-apps/api/window").then(async ({ getCurrentWindow }) => {
      const w = getCurrentWindow();
      const stop = await w.onResized(() => void w.isFullscreen().then(check));
      if (!alive) {
        stop();
        return;
      }
      off = stop;
      check(await w.isFullscreen());
    });
    return () => {
      alive = false;
      off();
      window.removeEventListener("keydown", onKey);
    };
  }, [on, change]);

  return [on, change];
}

interface Props {
  title: string;
  live: LiveClient;
  queries: Readonly<Record<string, BoardQuery>>;
  viewing: boolean;
  /** Absent where editing is not available, as in a shared read-only board. */
  onMode?: () => void;
  onExit: () => void;
}

/** The corner control in full screen: board title, live state, view or edit, and leave. It fades when the pointer rests. */
export function FullscreenControl({ title, live, queries, viewing, onMode, onExit }: Readonly<Props>) {
  useSyncExternalStore(live.subscribe, () => live.version);
  const [now, setNow] = useState(Date.now);
  const status = boardStatus(Object.entries(queries).map(([id, q]) => ({ paused: !!q.paused, status: shownStatus(live.state(id), now) })));
  const [shown, setShown] = useState(true);
  const timer = useRef(0);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    const wake = () => {
      setShown(true);
      clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setShown(false), IDLE_MS);
    };
    wake();
    window.addEventListener("pointermove", wake);
    window.addEventListener("keydown", wake);
    return () => {
      clearTimeout(timer.current);
      window.removeEventListener("pointermove", wake);
      window.removeEventListener("keydown", wake);
    };
  }, []);

  return (
    <div className="fullscreen-control" data-shown={shown} role="toolbar" aria-label="Pantalla completa">
      <span className="fs-title">{title}</span>
      {status && <span className={`fs-live ${status.tone}`}>{status.label}</span>}
      {onMode && (
        <button className="fs-button" onClick={onMode} aria-keyshortcuts="Meta+Shift+E Control+Shift+E">
          {viewing ? <PencilIcon /> : <EyeIcon />}
          {viewing ? "Editar" : "Modo vista"}
        </button>
      )}
      <button className="icon fs-exit" onClick={onExit} aria-label="Salir de pantalla completa" title="Salir de pantalla completa (Esc)">
        <ShrinkIcon />
      </button>
    </div>
  );
}

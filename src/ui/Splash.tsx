import { useEffect, useRef, type CSSProperties } from "react";
import { BRAND } from "../brand";
import { Say, useReducedMotion } from "./Onboarding";
import { LiveMark, type LiveMarkHandle } from "./onboarding/LiveMark";
import { motionVars } from "./onboarding/motion";
import { focusOnMount } from "./SignInScreen";

export function Splash({ onStart }: Readonly<{ onStart: () => void }>) {
  const mark = useRef<LiveMarkHandle>(null);
  const reduced = useReducedMotion();
  useEffect(() => {
    if (reduced) return;
    const look = (e: PointerEvent) => mark.current?.lookAt({ x: e.clientX, y: e.clientY });
    const away = () => mark.current?.lookAt(null);
    window.addEventListener("pointermove", look);
    document.documentElement.addEventListener("pointerleave", away);
    return () => {
      window.removeEventListener("pointermove", look);
      document.documentElement.removeEventListener("pointerleave", away);
    };
  }, [reduced]);
  return (
    <div className="access splash" style={motionVars() as CSSProperties}>
      <div className="access-drag" data-tauri-drag-region />
      <main className="splash-body" aria-label={BRAND.product}>
        <LiveMark ref={mark} size={112} reduced={reduced} />
        <h1 className="splash-title">{BRAND.product}</h1>
        <Say text="Pídele algo a tu IA y Trama lo dibuja." />
        <button type="button" className="primary splash-start" ref={focusOnMount} onClick={onStart}>Comenzar</button>
      </main>
    </div>
  );
}

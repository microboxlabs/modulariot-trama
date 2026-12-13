import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { readersText } from "../../board/prepnode";
import { SHEET, type Miniatures } from "../../prep/miniatures";

const QUALITY_WORD = { example: "Ejemplo", sample: "Muestra" } as const;

function Picture({ source }: Readonly<{ source: CanvasImageSource | null }>) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const c = ref.current;
    const ctx = c?.getContext("2d");
    if (!c || !ctx || !source) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = SHEET.w * dpr;
    c.height = SHEET.h * dpr;
    ctx.drawImage(source, 0, 0, c.width, c.height);
  }, [source]);
  return source ? <canvas ref={ref} className="pp-pic" /> : <span className="pp-pic pp-pic-wait" aria-hidden="true" />;
}

/** The right column of a table's sheet: the boards that read it, as pictures that open them. */
export function Readers({ table, miniatures, onOpen }: Readonly<{ table: string; miniatures: Miniatures; onOpen: (board: string) => void }>) {
  useSyncExternalStore(miniatures.subscribe, () => miniatures.version);
  const readers = miniatures.looks(table, SHEET);
  return (
    <aside className="pp-side" aria-label="Pizarras que la usan">
      {readers.length ? (
        <>
          <h4 className="pp-side-title">{readersText(readers.length)}</h4>
          {readers.map((r) => (
            <button key={r.id} type="button" className="pp-board" onClick={() => onOpen(r.id)} aria-label={`Abrir ${r.title || "Sin título"}`}>
              <span className={r.quality ? "pp-big marked" : "pp-big"} aria-hidden="true">
                <Picture source={r.picture} />
                {r.quality && <span className="pp-chip pp-bq">{QUALITY_WORD[r.quality]}</span>}
              </span>
              <span className="pp-bn">{r.title || "Sin título"}</span>
            </button>
          ))}
        </>
      ) : (
        <p className="pp-none">Ninguna pizarra la usa todavía.</p>
      )}
    </aside>
  );
}

import { useState, useSyncExternalStore } from "react";
import type { QueryKind } from "../../board/document";
import { connectionUse, remapConnection } from "../../board/query";
import type { BoardStore } from "../../board/store";
import type { LiveClient } from "../../live/client";
import { Modal } from "../Modal";
import { compatible, kindOfConnection, rememberConnection } from "./catalog";

interface Props {
  store: BoardStore;
  live: LiveClient;
  onClose: () => void;
  onDone: (message: string) => void;
}

const plural = (n: number) => `${n} ${n === 1 ? "consulta" : "consultas"}`;

/** Moves every query of the board from one connection to another of the same kind, as one step. */
export function RemapDialog({ store, live, onClose, onDone }: Readonly<Props>) {
  const doc = useSyncExternalStore(store.subscribe, store.get);
  useSyncExternalStore(live.subscribe, () => live.version);
  const known = live.connections ?? [];
  const use = [...connectionUse(doc)];
  const [from, setFrom] = useState(use[0]?.[0] ?? "");
  const [to, setTo] = useState("");
  const source = known.find((c) => c.id === from);
  const kinds = new Set(Object.values(doc.queries).filter((q) => q.connectionId === from).map((q) => q.kind));
  const kind: QueryKind | undefined = source ? kindOfConnection(source) : [...kinds][0];
  const targets = kind && kinds.size <= 1 ? compatible(known, kind).filter((c) => c.id !== from) : [];
  const count = use.find(([id]) => id === from)?.[1] ?? 0;

  const apply = (e: React.FormEvent) => {
    e.preventDefault();
    if (!from || !to) return;
    let n = 0;
    store.edit((d) => {
      n = remapConnection(d, from, to);
    });
    rememberConnection(to, known);
    onDone(`${plural(n)} ahora ${n === 1 ? "usa" : "usan"} «${known.find((c) => c.id === to)?.name ?? to}»`);
    onClose();
  };

  return (
    <Modal label="Cambiar conexión" className="sheet live-dialog" onClose={onClose}>
      <h2>Cambiar conexión</h2>
      <form className="live-form" onSubmit={apply}>
        {use.length === 0 ? (
          <p className="live-probe">Esta pizarra no tiene consultas.</p>
        ) : (
          <>
            <div className="row">
              <label>
                <span>Desde</span>
                <select value={from} onChange={(e) => { setFrom(e.target.value); setTo(""); }} data-autofocus="">
                  {use.map(([id, n]) => (
                    <option key={id} value={id}>{(known.find((c) => c.id === id)?.name ?? "Falta en este equipo") + ` · ${plural(n)}`}</option>
                  ))}
                </select>
              </label>
              <label>
                <span>Hacia</span>
                <select value={to} onChange={(e) => setTo(e.target.value)}>
                  <option value="">{targets.length ? "Elige una conexión" : "No hay conexiones compatibles"}</option>
                  {targets.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </label>
            </div>
            <p className="live-probe">
              {to ? `Cambiarán ${plural(count)}. El texto de cada consulta no cambia.` : "Solo se ofrecen conexiones del mismo tipo de consulta."}
            </p>
          </>
        )}
        <button className="signin" type="submit" disabled={!from || !to}>Cambiar</button>
      </form>
    </Modal>
  );
}

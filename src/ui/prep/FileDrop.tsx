import { useEffect, useState } from "react";
import type { BoardMode } from "../../board/access";
import { isSourceNode, prepSpecOf } from "../../board/prep";
import type { BoardStore } from "../../board/store";
import type { BoardView } from "../../board/view";
import type { PrepClient } from "../../prep/client";
import { prepError } from "../../prep/transport";
import { isDesktop } from "../../storage/storage";
import { claimCanvasDrops, dropClaim, type DropEvent, type DroppedFile, type FileDrag } from "../drops";
import { errorText } from "../../prep/errors";
import { fileSourceSpec, isDataFile, routeDrop } from "./drop";

const NEXT = 32;

/** Whether the client point is on the board itself, not on a panel above it. */
export function overBoard(x: number, y: number): boolean {
  const el = document.elementFromPoint(x, y);
  return !!el && (el.matches("canvas.board") || !!el.closest(".live-overlay"));
}

export interface DropTarget {
  view: Pick<BoardView, "worldAt" | "sourceAt" | "addPrep">;
  store: Pick<BoardStore, "get">;
  prep: Pick<PrepClient, "setDoc" | "loadFile" | "run">;
}

/** Loads the data files of a drop on the board into sources; returns the files it leaves to the composer. */
export function dropOnBoard(e: DropEvent, onBoard: boolean, { view, store, prep }: DropTarget, fail: (e: unknown) => void): DroppedFile[] {
  if (!onBoard) return e.files;
  const at = view.worldAt(e);
  const under = view.sourceAt(at);
  const node = under ? store.get().nodes[under] : undefined;
  const fileSource = isSourceNode(node) && prepSpecOf(node)?.origin.type === "file" ? node.id : null;
  const plan = routeDrop(e.files, true, fileSource);
  if (!plan.loads.length) return plan.rest;
  const ids: string[] = [];
  plan.loads.forEach(({ file, into }, i) => {
    ids.push(into ?? view.addPrep("source", { x: at.x + i * NEXT, y: at.y + i * NEXT }, (taken) => fileSourceSpec(file.name, taken)));
  });
  prep.setDoc(store.get());
  plan.loads
    .reduce<Promise<unknown>>((done, { file }, i) => done.then(() => prep.loadFile(ids[i], { token: file.token }, file.name)), Promise.resolve())
    .then(() => prep.run({ nodes: ids }))
    .catch(fail);
  return plan.rest;
}

const DATA_TYPE = /csv|excel|spreadsheet|json|tab-separated|text\/plain|parquet|opendocument/;
const draggingData = (e: DragEvent) => [...(e.dataTransfer?.items ?? [])].some((it) => it.kind === "file" && (it.type === "" || DATA_TYPE.test(it.type)));
const browserFile = (f: File): DroppedFile => ({ token: `browser/${f.name}`, name: f.name, size: f.size, image: f.type.startsWith("image/") });

interface Props {
  view: BoardView;
  store: BoardStore;
  prep: PrepClient;
  mode: BoardMode;
  onToast: (message: string) => void;
}

/** Data files dragged over the board: the hint at the pointer, the ring on sources that take a file, and the drop. */
export function FileDrop({ view, store, prep, mode, onToast }: Readonly<Props>) {
  const [hint, setHint] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (mode !== "edit") return;
    const fail = (e: unknown) => onToast(errorText(prepError(e)));
    const take = (e: DropEvent) => dropOnBoard(e, overBoard(e.x, e.y), { view, store, prep }, fail);
    const drag = (d: FileDrag) => {
      const on = d.phase !== "leave" && d.data && !dropClaim() && overBoard(d.x, d.y);
      setHint(on ? { x: d.x, y: d.y } : null);
      view.setFileDrag(d.phase !== "leave" && d.data && !dropClaim());
    };
    const end = () => {
      setHint(null);
      view.setFileDrag(false);
    };
    const offClaim = claimCanvasDrops((e) => {
      end();
      return take(e);
    });

    if (isDesktop()) {
      let off = () => {};
      let gone = false;
      import("@tauri-apps/api/event")
        .then(({ listen }) => listen<FileDrag>("file-drag", (e) => drag(e.payload)))
        .then((u) => {
          if (gone) u();
          else off = u;
        })
        .catch(() => {});
      return () => {
        gone = true;
        off();
        offClaim();
        end();
      };
    }

    const over = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      drag({ phase: "over", x: e.clientX, y: e.clientY, data: draggingData(e) });
    };
    const leave = (e: DragEvent) => {
      if (!e.relatedTarget) end();
    };
    const drop = (e: DragEvent) => {
      const files = [...(e.dataTransfer?.files ?? [])];
      if (!files.length) return;
      e.preventDefault();
      end();
      if (files.some((f) => isDataFile(f.name))) take({ x: e.clientX, y: e.clientY, files: files.map(browserFile) });
    };
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
      offClaim();
      end();
    };
  }, [view, store, prep, mode, onToast]);

  if (!hint) return null;
  return (
    <div className="drop-hint" style={{ left: hint.x, top: hint.y }} aria-live="polite">
      <span>Suelta el archivo para agregarlo como fuente</span>
    </div>
  );
}

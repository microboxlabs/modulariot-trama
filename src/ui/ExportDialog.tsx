import { useMemo, useState } from "react";
import { createAssets } from "../board/assets";
import { isActiveBoard, type BoardDoc, type BoardSummary } from "../board/document";
import { fetchMapboxToken } from "../board/basemap/token";
import type { BoardView } from "../board/view";
import { boardImage, lastRows, nodeLabel, type ImageFormat } from "../export/exporter";
import { BASE_DPI, pictureSize, pngScale, type Quality } from "../export/render";
import { chooseFolder, fileName, numbered, revealFile, saveFile, saveInFolder } from "../export/save";
import { storyHtml, storyPdf, type StoryFormat } from "../story/export";
import { boardStory } from "../story/transform";
import type { LiveClient } from "../live/client";
import type { Project } from "../projects/projects";
import { isDesktop } from "../storage/storage";
import { Modal } from "./Modal";

export type ExportScope = { kind: "board" } | { kind: "selection"; ids: string[] } | { kind: "node"; id: string } | { kind: "folder"; folder: Project };

interface FolderBoards {
  list(): Promise<BoardSummary[]>;
  load(id: string): Promise<BoardDoc>;
}

interface Props {
  start: ExportScope;
  view: BoardView | null;
  /** The folder of the open board, where its plan board may be. */
  folder: Project | null;
  live: LiveClient;
  /** The boards of a folder, saved and migrated. */
  folderBoards: (folder: Project) => FolderBoards;
  onClose: () => void;
}

const QUALITIES: { id: string; label: string; q: Quality }[] = [
  { id: "1x", label: "1x", q: { scale: 1 } },
  { id: "2x", label: "2x", q: { scale: 2 } },
  { id: "4x", label: "4x", q: { scale: 4 } },
  { id: "150", label: "150 ppp", q: { dpi: 150 } },
  { id: "300", label: "300 ppp", q: { dpi: 300 } },
];

const NUM = new Intl.NumberFormat("es");
const SCALE = new Intl.NumberFormat("es", { maximumFractionDigits: 1 });

type Format = ImageFormat | StoryFormat;

const IMAGE_FORMATS: { id: ImageFormat; label: string }[] = [
  { id: "png", label: "PNG" },
  { id: "svg", label: "SVG" },
];

const DOCUMENT_FORMATS: { id: StoryFormat; label: string; hint: string }[] = [
  { id: "slides", label: "Presentación", hint: "Diapositivas 16:9 en un archivo HTML: avanza con las flechas o con un clic. Al imprimirla sale una diapositiva por página." },
  { id: "page", label: "Página web", hint: "Un artículo en un archivo HTML que se lee bien en el teléfono y en el computador." },
  { id: "report", label: "Informe PDF", hint: "Un informe A4. Se abre el cuadro de impresión: elige «Guardar como PDF»." },
];

const isImage = (f: Format): f is ImageFormat => f === "png" || f === "svg";

type Done = { saved: string[]; folder: string | null; notes: string[]; printed?: boolean };

const PLAN = /^plan:/i;

/** Export of the open board, a selection, one node or every board of a folder, as an image or as a story document. */
export function ExportDialog({ start, view, folder, live, folderBoards, onClose }: Readonly<Props>) {
  const doc = view?.exportSource().doc ?? null;
  const selection = useMemo(() => (start.kind === "selection" ? start.ids : (view?.selectedIds() ?? [])), [start, view]);
  const [scope, setScope] = useState<ExportScope>(start);
  const [format, setFormat] = useState<Format>("png");
  const [quality, setQuality] = useState("2x");
  const [progress, setProgress] = useState("");
  const [done, setDone] = useState<Done | null>(null);
  const q = QUALITIES.find((x) => x.id === quality)!.q;

  const choices: { scope: ExportScope; label: string }[] = [];
  if (scope.kind === "folder") choices.push({ scope, label: `Todas las pizarras de «${scope.folder.name}»` });
  else {
    choices.push({ scope: { kind: "board" }, label: "Pizarra completa" });
    const onlyTheNode = start.kind === "node" && selection.length === 1 && selection[0] === start.id;
    if (selection.length && !onlyTheNode) choices.push({ scope: { kind: "selection", ids: selection }, label: selection.length === 1 ? "El nodo seleccionado" : `Los ${selection.length} nodos seleccionados` });
    if (start.kind === "node" && doc) choices.push({ scope: start, label: `Nodo «${nodeLabel(doc, start.id)}»` });
  }
  const scopeKey = (s: ExportScope) => (s.kind === "selection" ? "selection" : s.kind);

  const story = !isImage(format);
  const ids = story ? undefined : scope.kind === "selection" ? scope.ids : scope.kind === "node" ? [scope.id] : undefined;
  const size = doc && scope.kind !== "folder" ? pictureSize(doc, ids) : null;
  let sizeLine = "";
  if (size && format === "png") {
    const { scale, reduced } = pngScale(size, q);
    const px = `${NUM.format(Math.round(size.width * scale))} × ${NUM.format(Math.round(size.height * scale))} px, ${NUM.format(Math.round(BASE_DPI * scale))} ppp`;
    sizeLine = reduced ? `${px}. La pizarra es grande: sale a ${SCALE.format(scale)}x, el máximo que cabe en una imagen.` : `${px}.`;
  } else if (format === "svg") sizeLine = "Vectorial: el texto sigue siendo texto y se amplía sin perder nitidez.";
  else if (story) sizeLine = DOCUMENT_FORMATS.find((d) => d.id === format)!.hint;
  if (scope.kind !== "folder" && !size) sizeLine = "No hay nada que exportar: el modo vista no muestra estos nodos.";

  const planOf = async (current: BoardDoc): Promise<BoardDoc | null> => {
    if (!folder || PLAN.test(current.title)) return null;
    const boards = folderBoards(folder);
    const plan = (await boards.list().catch(() => [])).find((b) => isActiveBoard(b) && PLAN.test(b.title) && b.id !== current.id);
    return plan ? boards.load(plan.id).catch(() => null) : null;
  };

  const exportDocument = async (kind: StoryFormat): Promise<Done | null> => {
    if (!view || !doc) throw new Error("Abre la pizarra para exportarla.");
    const src = view.exportSource();
    const story = boardStory(src.doc, { plan: await planOf(src.doc) });
    if (kind === "report") return { saved: [], folder: null, notes: await storyPdf(story, src), printed: true };
    const file = await storyHtml(kind, story, src);
    const name = fileName(kind === "slides" ? `${story.title} - presentación` : story.title, "html");
    const path = await saveFile(new TextEncoder().encode(file.html), name, "html");
    return path ? { saved: [path], folder: null, notes: file.problems } : null;
  };

  const exportOne = async (): Promise<Done | null> => {
    if (!view || !doc) throw new Error("Abre la pizarra para exportarla.");
    if (!isImage(format)) return exportDocument(format);
    const img = await boardImage(view.exportSource(), format, q, ids);
    let title = doc.title;
    if (scope.kind === "node") title = `${doc.title} - ${nodeLabel(doc, scope.id)}`;
    else if (scope.kind === "selection") title = `${doc.title} - selección`;
    const path = await saveFile(img.bytes, fileName(title, format), format);
    if (!path) return null;
    const notes = [...img.problems];
    if (img.reduced) notes.push(`La imagen se redujo a ${NUM.format(img.width)} × ${NUM.format(img.height)} px para caber en un archivo.`);
    return { saved: [path], folder: null, notes };
  };

  const exportFolder = async (folder: Project): Promise<Done | null> => {
    const target = await chooseFolder();
    if (target === null) return null;
    const boards = folderBoards(folder);
    const list = (await boards.list()).filter(isActiveBoard);
    if (!list.length) throw new Error("La carpeta no tiene pizarras.");
    const images = createAssets(folder.id, isDesktop());
    const token = await fetchMapboxToken();
    const saved: string[] = [];
    const notes = new Set<string>();
    const used = new Map<string, number>();
    for (const [i, b] of list.entries()) {
      setProgress(`Exportando ${i + 1} de ${list.length}: ${b.title || "Sin título"}…`);
      try {
        const board = await boards.load(b.id);
        const { rows, unread } = await lastRows(board, (query) => live.read(query));
        const img = await boardImage({ doc: board, live: rows, images, maps: { token } }, format as ImageFormat, q);
        if (unread) notes.add(`«${board.title}» tiene vistas sin datos: este equipo no las ha leído. Abre la pizarra y vuelve a exportarla.`);
        const name = fileName(board.title, format as ImageFormat);
        const n = (used.get(name) ?? 0) + 1;
        used.set(name, n);
        saved.push(await saveInFolder(target, img.bytes, numbered(name, n), format as ImageFormat));
        img.problems.forEach((p) => notes.add(p));
        if (img.reduced) notes.add(`«${board.title}» se redujo para caber en un archivo.`);
      } catch (e) {
        notes.add(`«${b.title || "Sin título"}» no se exportó: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    setProgress("");
    return { saved, folder: target, notes: [...notes] };
  };

  const run = async () => {
    if (done) return true;
    const result = scope.kind === "folder" ? await exportFolder(scope.folder) : await exportOne();
    if (result) setDone(result);
    return false;
  };

  if (done) {
    const where = done.folder || done.saved[0] || "";
    const count = done.saved.length;
    const images = count === 1 ? "1 imagen" : `${count} imágenes`;
    let saved = <>Se guardó en <span className="export-path">{where}</span></>;
    if (done.printed) saved = <>El informe está en el cuadro de impresión. Elige «Guardar como PDF» para guardarlo.</>;
    else if (done.folder === "") saved = <>Se descargaron {images}.</>;
    else if (done.folder) saved = <>Se guardaron {images} en <span className="export-path">{where}</span></>;
    return (
      <Modal label="Exportación lista" className="sheet dialog-form export-dialog" onClose={onClose}>
        <h2>Exportación lista</h2>
        <p className="export-saved">{saved}</p>
        {done.notes.length > 0 && (
          <ul className="export-notes">
            {done.notes.map((n) => <li key={n}>{n}</li>)}
          </ul>
        )}
        <div className="dialog-actions">
          {isDesktop() && done.saved.length > 0 && (
            <button type="button" className="secondary" onClick={() => void revealFile(done.saved[0])}>Mostrar en Finder</button>
          )}
          <button type="button" className="signin" data-autofocus="" onClick={onClose}>Listo</button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal label="Exportar" className="export-dialog" onClose={onClose} action={{ label: progress ? "Exportando…" : format === "report" ? "Imprimir" : "Exportar", run, disabled: scope.kind !== "folder" && !size }}>
      <div className="export-field" role="radiogroup" aria-label="Formato">
        <span className="export-label">Imagen</span>
        <div className="segmented">
          {IMAGE_FORMATS.map((f) => (
            <button key={f.id} type="button" role="radio" aria-checked={format === f.id} className={format === f.id ? "on" : ""} onClick={() => setFormat(f.id)}>
              {f.label}
            </button>
          ))}
        </div>
        {scope.kind !== "folder" && (
          <>
            <span className="export-label export-label-next">Documento que cuenta lo encontrado</span>
            <div className="segmented">
              {DOCUMENT_FORMATS.map((f) => (
                <button key={f.id} type="button" role="radio" aria-checked={format === f.id} className={format === f.id ? "on" : ""} onClick={() => setFormat(f.id)}>
                  {f.label}
                </button>
              ))}
            </div>
          </>
        )}
      </div>
      {!story && (
        <label className="export-field">
          <span className="export-label">Qué exportar</span>
          <select className="dialog-input" value={scopeKey(scope)} disabled={choices.length < 2} onChange={(e) => setScope(choices.find((c) => scopeKey(c.scope) === e.target.value)!.scope)}>
            {choices.map((c) => <option key={scopeKey(c.scope)} value={scopeKey(c.scope)}>{c.label}</option>)}
          </select>
        </label>
      )}
      {format === "png" && (
        <label className="export-field">
          <span className="export-label">Calidad</span>
          <select className="dialog-input" value={quality} onChange={(e) => setQuality(e.target.value)}>
            {QUALITIES.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
          </select>
        </label>
      )}
      {scope.kind === "folder" && <p className="export-hint">Una imagen por pizarra{isDesktop() ? ", en la carpeta que elijas" : ""}, con los datos que este equipo leyó por última vez.</p>}
      {sizeLine && <p className="export-hint">{sizeLine}</p>}
      {progress && <p className="export-progress" role="status">{progress}</p>}
    </Modal>
  );
}

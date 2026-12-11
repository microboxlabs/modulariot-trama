import { useMemo, useState } from "react";
import { createAssets, type Assets } from "../board/assets";
import { isActiveBoard, type BoardDoc, type BoardSummary } from "../board/document";
import { fetchMapboxToken } from "../board/basemap/token";
import type { BoardView } from "../board/view";
import { boardImage, lastRows, nodeLabel, type ImageFormat } from "../export/exporter";
import { BASE_DPI, pictureSize, pngScale, type Quality } from "../export/render";
import { chooseFolder, fileName, numbered, revealFile, saveFile, saveInFolder } from "../export/save";
import { inOrder } from "../export/sequence";
import { storyHtml, storyPdf, type StoryFormat } from "../story/export";
import { track } from "../telemetry/telemetry";
import { boardStory, planBoardOf } from "../story/transform";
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

function scopeChoices(scope: ExportScope, start: ExportScope, selection: string[], doc: BoardDoc | null): { scope: ExportScope; label: string }[] {
  if (scope.kind === "folder") return [{ scope, label: `Todas las pizarras de «${scope.folder.name}»` }];
  const choices: { scope: ExportScope; label: string }[] = [{ scope: { kind: "board" }, label: "Pizarra completa" }];
  const onlyTheNode = start.kind === "node" && selection.length === 1 && selection[0] === start.id;
  if (selection.length && !onlyTheNode) choices.push({ scope: { kind: "selection", ids: selection }, label: selection.length === 1 ? "El nodo seleccionado" : `Los ${selection.length} nodos seleccionados` });
  if (start.kind === "node" && doc) choices.push({ scope: start, label: `Nodo «${nodeLabel(doc, start.id)}»` });
  return choices;
}

function scopeIds(scope: ExportScope): string[] | undefined {
  if (scope.kind === "selection") return scope.ids;
  return scope.kind === "node" ? [scope.id] : undefined;
}

function pngHint(size: { width: number; height: number }, q: Quality): string {
  const { scale, reduced } = pngScale(size, q);
  const px = `${NUM.format(Math.round(size.width * scale))} × ${NUM.format(Math.round(size.height * scale))} px, ${NUM.format(Math.round(BASE_DPI * scale))} ppp`;
  return reduced ? `${px}. La pizarra es grande: sale a ${SCALE.format(scale)}x, el máximo que cabe en una imagen.` : `${px}.`;
}

/** The line under the choices: the image size, what SVG keeps, what the document is, or why nothing can be exported. */
function formatHint(format: Format, size: { width: number; height: number } | null, q: Quality, folderScope: boolean): string {
  if (!folderScope && !size) return "No hay nada que exportar: el modo vista no muestra estos nodos.";
  if (size && format === "png") return pngHint(size, q);
  if (format === "svg") return "Vectorial: el texto sigue siendo texto y se amplía sin perder nitidez.";
  if (!isImage(format)) return DOCUMENT_FORMATS.find((d) => d.id === format)!.hint;
  return "";
}

function actionLabel(progress: string, format: Format): string {
  if (progress) return "Exportando…";
  return format === "report" ? "Imprimir" : "Exportar";
}

/** One folder export: where it writes, what it reads with, and what it has written so far. */
interface FolderRun {
  target: string;
  boards: FolderBoards;
  images: Assets;
  token: string | null;
  live: LiveClient;
  format: ImageFormat;
  q: Quality;
  saved: string[];
  notes: Set<string>;
  used: Map<string, number>;
}

async function exportFolderBoard(run: FolderRun, b: BoardSummary): Promise<void> {
  try {
    const board = await run.boards.load(b.id);
    const { rows, unread } = await lastRows(board, (query) => run.live.read(query));
    const img = await boardImage({ doc: board, live: rows, images: run.images, maps: { token: run.token } }, run.format, run.q);
    if (unread) run.notes.add(`«${board.title}» tiene vistas sin datos: este equipo no las ha leído. Abre la pizarra y vuelve a exportarla.`);
    const name = fileName(board.title, run.format);
    const n = (run.used.get(name) ?? 0) + 1;
    run.used.set(name, n);
    run.saved.push(await saveInFolder(run.target, img.bytes, numbered(name, n), run.format));
    img.problems.forEach((p) => run.notes.add(p));
    if (img.reduced) run.notes.add(`«${board.title}» se redujo para caber en un archivo.`);
  } catch (e) {
    run.notes.add(`«${b.title || "Sin título"}» no se exportó: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function savedMessage(done: Done) {
  const where = done.folder || done.saved[0] || "";
  const count = done.saved.length;
  const images = count === 1 ? "1 imagen" : `${count} imágenes`;
  if (done.printed) return <>El informe está en el cuadro de impresión. Elige «Guardar como PDF» para guardarlo.</>;
  if (done.folder === "") return <>Se descargaron {images}.</>;
  if (done.folder) return <>Se guardaron {images} en <span className="export-path">{where}</span></>;
  return <>Se guardó en <span className="export-path">{where}</span></>;
}

function ExportDone({ done, onClose }: Readonly<{ done: Done; onClose: () => void }>) {
  return (
    <Modal label="Exportación lista" className="sheet dialog-form export-dialog" onClose={onClose}>
      <h2>Exportación lista</h2>
      <p className="export-saved">{savedMessage(done)}</p>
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

const folderHint = () => `Una imagen por pizarra${isDesktop() ? ", en la carpeta que elijas" : ""}, con los datos que este equipo leyó por última vez.`;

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

  const choices = scopeChoices(scope, start, selection, doc);
  const scopeKey = (s: ExportScope) => (s.kind === "selection" ? "selection" : s.kind);

  const story = !isImage(format);
  const ids = story ? undefined : scopeIds(scope);
  const size = doc && scope.kind !== "folder" ? pictureSize(doc, ids) : null;
  const sizeLine = formatHint(format, size, q, scope.kind === "folder");

  const planOf = (current: BoardDoc) => (folder ? planBoardOf(current, folderBoards(folder)) : Promise.resolve(null));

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
    const run: FolderRun = { target, boards, images, token, live, format: format as ImageFormat, q, saved: [], notes: new Set(), used: new Map() };
    await inOrder(list, async (b, i) => {
      setProgress(`Exportando ${i + 1} de ${list.length}: ${b.title || "Sin título"}…`);
      await exportFolderBoard(run, b);
    });
    setProgress("");
    return { saved: run.saved, folder: target, notes: [...run.notes] };
  };

  const run = async () => {
    if (done) return true;
    const result = scope.kind === "folder" ? await exportFolder(scope.folder) : await exportOne();
    if (result) {
      if (result.saved.length > 0 || result.printed) track("board_exported", { format });
      setDone(result);
    }
    return false;
  };

  if (done) return <ExportDone done={done} onClose={onClose} />;

  return (
    <Modal label="Exportar" className="export-dialog" onClose={onClose} action={{ label: actionLabel(progress, format), run, disabled: scope.kind !== "folder" && !size }}>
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
      {scope.kind === "folder" && <p className="export-hint">{folderHint()}</p>}
      {sizeLine && <p className="export-hint">{sizeLine}</p>}
      {progress && <output className="export-progress">{progress}</output>}
    </Modal>
  );
}

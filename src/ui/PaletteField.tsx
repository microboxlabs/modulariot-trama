import type { CSSProperties } from "react";
import { PALETTES, paletteOf, type Palette } from "../board/kinds/color";
import { Modal } from "./Modal";

function Swatches({ palette }: Readonly<{ palette: Palette }>) {
  return (
    <span className="palette-swatches" aria-hidden="true">
      {palette.day.map((day, i) => <i key={day} style={{ "--day": day, "--night": palette.night[i] } as CSSProperties} />)}
    </span>
  );
}

interface FieldProps {
  legend: string;
  /** The palette chosen at this level; null takes the one of the level above. */
  value: string | null;
  /** The level above: its name and the palette it gives. */
  inherit?: { label: string; palette: Palette };
  onChange: (id: string | null) => void;
}

export function PaletteField({ legend, value, inherit, onChange }: Readonly<FieldProps>) {
  const shown = inherit ? value : paletteOf(value ?? PALETTES[0].id).id;
  const options = [
    ...(inherit ? [{ id: null, label: inherit.label, palette: inherit.palette }] : []),
    ...PALETTES.map((palette) => ({ id: palette.id, label: palette.label, palette })),
  ];
  return (
    <fieldset className="palette-field">
      <legend>{legend}</legend>
      <div className="palette-pick" role="radiogroup" aria-label={legend}>
        {options.map((o) => (
          <button type="button" key={o.id ?? "inherit"} role="radio" aria-checked={shown === o.id} className="palette-tile" onClick={() => onChange(o.id)}>
            <Swatches palette={o.palette} />
            <span>{o.label}</span>
          </button>
        ))}
      </div>
    </fieldset>
  );
}

interface DialogProps {
  /** Absent when the dialog opens from the project's menu. */
  board?: { value: string | null; onChange: (id: string | null) => void };
  project: string | null;
  projectName: string;
  onProject: (id: string | null) => void;
  onClose: () => void;
}

/** The palettes of a board and of its project. A view's own is in its dialog. */
export function PaletteDialog({ board, project, projectName, onProject, onClose }: Readonly<DialogProps>) {
  return (
    <Modal label="Colores" className="sheet palette-dialog" onClose={onClose}>
      <h2>Colores</h2>
      {board && <PaletteField legend="Esta pizarra" value={board.value} inherit={{ label: "Los del proyecto", palette: paletteOf(project) }} onChange={board.onChange} />}
      <PaletteField legend={`Proyecto «${projectName}»`} value={project} onChange={(id) => onProject(id === PALETTES[0].id ? null : id)} />
      <p className="live-probe">Cada vista puede tener su propia paleta en su diálogo. Los colores de estado (normal, aviso, crítico) no cambian.</p>
    </Modal>
  );
}

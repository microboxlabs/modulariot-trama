import { useReducer } from "react";
import { isLive } from "../../board/document";
import { parseSpec } from "../../board/kinds";
import { BASEMAPS, TRAFFIC, defaultLayer, type MapSpec } from "../../board/kinds/map.info";
import { waitingLines } from "../../board/live";
import type { BoardStore } from "../../board/store";
import type { BoardView } from "../../board/view";
import { failureLines, shownStatus, type QueryState } from "../../live/client";
import { Menu, type MenuEntry } from "../Menu";
import { MAP_BUTTONS_MIN_K } from "./MapSearch";

export const LayerIcon = ({ d, size = 16 }: Readonly<{ d: string; size?: number }>) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);

export const LAYERS_ICON = "M8 2.5l5.5 3l-5.5 3l-5.5-3zM2.5 8.2L8 11.2l5.5-3M2.5 10.9L8 13.9l5.5-3";
const SHAPES_ICON = "M3 5.2L8 2.5l5 2.7v5.6L8 13.5l-5-2.7z";
const POINTS_ICON = "M5 5.5h.01M11 4.5h.01M8 8.5h.01M4.5 11.5h.01M11.5 11h.01";

export const PLACES_FORBIDDEN = "Tu usuario no tiene permiso para ver los lugares de esta organización";

export function mapSpecOf(spec: Record<string, unknown>): MapSpec | null {
  const r = parseSpec("map", spec);
  return "spec" in r ? (r.spec as MapSpec) : null;
}

export function setMapSpec(store: BoardStore, id: string, patch: (s: MapSpec) => Partial<MapSpec>) {
  store.edit((d) => {
    const node = d.nodes[id];
    if (!isLive(node) || node.view.kind !== "map") return;
    const now = mapSpecOf(node.view.spec);
    if (!now) return;
    const r = parseSpec("map", { ...node.view.spec, ...patch(now) });
    if ("spec" in r) node.view = { kind: "map", spec: r.spec };
  });
}

/** Why a layer shows nothing, in a few words; null while it shows its rows. */
export function layerNote(state: QueryState | undefined, path: string | undefined, model?: { items: number; missing: string | null }): { text: string; failed: boolean } | null {
  const status = shownStatus(state);
  if (status === "error" && state?.error?.status === 403) {
    return { text: path && /(^|\/)places(\/|$)/.test(path) ? PLACES_FORBIDDEN : "Tu usuario no tiene permiso para ver estos datos", failed: true };
  }
  if (status === "error" && state?.error) return { text: failureLines(state.error, state.timeoutSeconds)[0], failed: true };
  if (status === "falta_credencial" || status === "falta_conexion" || status === "sin_definir") return { text: waitingLines(status, state)[0], failed: status !== "sin_definir" };
  if (!state?.reading) return { text: "Cargando…", failed: false };
  if (model?.missing) return { text: `La consulta no tiene la columna «${model.missing}»`, failed: true };
  if (!state.reading.rows.length) return { text: "Sin datos", failed: false };
  if (model && !model.items) return { text: "Sin geometrías válidas", failed: false };
  return null;
}

/** Whether any data layer of map `id` failed, for the dot on its layers button. */
export function layersFailed(view: BoardView, id: string): boolean {
  const models = view.layerModel(id);
  return view.layerFeeds(id).some((f) => layerNote(f.state, f.query?.path, models.find((m) => m.source === f.source))?.failed);
}

/**
 * Base map and data layers of a map. With `editable` the choices are saved in the board; otherwise a
 * layer's visibility changes for this session only and the base map is not offered.
 */
export function MapLayersMenu({ view, store, at, spec, editable, onClose }: Readonly<{ view: BoardView; store: BoardStore; at: { id: string; x: number; y: number }; spec: MapSpec; editable: boolean; onClose: () => void }>) {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const schematic = spec.basemap === "esquematico";
  const feeds = view.layerFeeds(at.id);
  const models = view.layerModel(at.id);
  const toggle = (source: string, visible: boolean) => {
    if (editable) {
      view.setLayerVisible(at.id, source, null);
      setMapSpec(store, at.id, (s) => {
        const has = s.layers.some((l) => l.source === source);
        return { layers: has ? s.layers.map((l) => (l.source === source ? { ...l, visible } : l)) : [...s.layers, { ...defaultLayer(source), visible }] };
      });
    } else view.setLayerVisible(at.id, source, visible);
    redraw();
  };
  const layers: MenuEntry[] = feeds.map((f) => {
    const model = models.find((m) => m.source === f.source);
    const note = layerNote(f.state, f.query?.path, model);
    return {
      label: model?.name ?? f.name ?? "Capa",
      icon: <LayerIcon d={model?.kind === "points" ? POINTS_ICON : SHAPES_ICON} />,
      checked: f.visible,
      hint: note?.text,
      stay: true,
      run: () => toggle(f.source, !f.visible),
    };
  });
  const items: MenuEntry[] = [];
  if (editable) {
    items.push(
      { heading: "Mapa base" },
      ...BASEMAPS.map((b) => ({ label: b.label, icon: <LayerIcon d={b.icon} />, checked: spec.basemap === b.id, run: () => setMapSpec(store, at.id, () => ({ basemap: b.id })) })),
      "sep",
      {
        label: TRAFFIC.label,
        icon: <LayerIcon d={TRAFFIC.icon} />,
        checked: spec.traffic,
        disabled: schematic,
        hint: schematic ? "Necesita un mapa base de Mapbox" : undefined,
        run: () => setMapSpec(store, at.id, (s) => ({ traffic: !s.traffic })),
      },
    );
  }
  if (layers.length) items.push(...(items.length ? ["sep" as const] : []), { heading: "Capas de datos" }, ...layers);
  const tall = items.length * 34;
  return (
    <div className="node-menu map-layers-menu" style={{ left: Math.max(8, Math.min(at.x, window.innerWidth - 268)), top: Math.max(8, Math.min(at.y, window.innerHeight - tall - 16)) }}>
      <Menu label="Capas del mapa" items={items} onClose={onClose} />
    </div>
  );
}

/** The layers button of a map: in edit mode always, in view mode when the map has data layers. */
export function MapLayersButton({ id, failed, onOpen }: Readonly<{ id: string; failed: boolean; onOpen: (at: { id: string; x: number; y: number }) => void }>) {
  return (
    <div className="map-layers" data-node={id} data-min-k={MAP_BUTTONS_MIN_K}>
      <button
        className={failed ? "map-layers-button failed" : "map-layers-button"}
        aria-label={failed ? "Capas del mapa: una capa no se pudo cargar" : "Capas del mapa"}
        title="Capas del mapa"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          onOpen({ id, x: r.right - 240, y: r.bottom + 6 });
        }}
      >
        <LayerIcon d={LAYERS_ICON} />
      </button>
    </div>
  );
}

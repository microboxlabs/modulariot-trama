import type { BasemapId } from "../kinds/map.info";

const STYLES: Record<Exclude<BasemapId, "esquematico" | "segun_tema">, string> = {
  calles: "mapbox://styles/mapbox/streets-v12",
  satelite: "mapbox://styles/mapbox/satellite-v9",
  satelite_calles: "mapbox://styles/mapbox/satellite-streets-v12",
  claro: "mapbox://styles/mapbox/light-v11",
  oscuro: "mapbox://styles/mapbox/dark-v11",
};

export const TRAFFIC_SOURCE = "mapbox://mapbox.mapbox-traffic-v1";

/** The Mapbox style of a base layer, or null for the schematic map. */
export function styleUrl(id: BasemapId, night: boolean): string | null {
  if (id === "esquematico") return null;
  if (id === "segun_tema") return night ? STYLES.oscuro : STYLES.claro;
  return STYLES[id];
}

/** Congestion colours of the traffic overlay: free flow to standstill. */
export const CONGESTION: Record<"low" | "moderate" | "heavy" | "severe", string> = {
  low: "#3f9b62",
  moderate: "#e7a33b",
  heavy: "#d9583b",
  severe: "#8f1d1d",
};

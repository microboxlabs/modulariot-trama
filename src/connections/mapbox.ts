/** Why `token` cannot be the Mapbox token of the app, or null. */
export function mapboxTokenProblem(token: string): string | null {
  const t = token.trim();
  if (t.startsWith("sk.")) return "Ese es un token secreto de Mapbox (sk.…). Usa el token público (pk.…): el mapa se dibuja en la ventana de Trama y un token secreto quedaría expuesto ahí.";
  if (!t.startsWith("pk.")) return "El token público de Mapbox empieza con pk.";
  return null;
}

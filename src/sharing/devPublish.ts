// Development only, for the browser build that has no native side: builds the publish body from the
// simulated dashboard server the way `share_publish` builds it from the local store. Never part of a release.
import { localServer } from "../dashboard/server";
import type { SimulatedServer } from "../dashboard/simulated";
import { ORGANIZATION_HEADER, ShareError, sharingApi } from "./api";
import type { ApiError, ShareDetail, UploadConnection, UploadCredential } from "./contract";
import type { PublishInput } from "./publish";

export async function devPublish(input: PublishInput): Promise<ShareDetail> {
  if (!import.meta.env.DEV) throw new ShareError(0, "unsupported", "Publicar necesita la app de escritorio.");
  const server = localServer() as SimulatedServer;
  const all = await server.listConnections();
  const refs = new Set(input.credentialRefs);
  const connections: UploadConnection[] = input.connectionIds.map((id) => {
    const c = all.find((x) => x.id === id);
    if (!c) throw new ShareError(0, "connection_missing", `La conexión ${id} ya no existe en este equipo.`);
    if (c.type === "MAPBOX") throw new ShareError(0, "connection_type_not_publishable", "Las conexiones de Mapbox no se publican con la pizarra.", { connectionId: id });
    if (c.credentialRef && !refs.has(c.credentialRef)) throw new ShareError(0, "credential_not_listed", `La credencial de «${c.name}» no está en la lista confirmada.`);
    const connection: UploadConnection["connection"] = { name: c.name, type: c.type, isActive: c.isActive, ...(c.description ? { description: c.description } : {}), ...(c.credentialRef ? { credentialRef: c.credentialRef } : {}) };
    if (c.type === "POSTGREST" || c.type === "BIGQUERY") connection.target = c.target;
    if (c.type !== "POSTGREST" && c.settings) connection.settings = c.settings;
    return { id, connection };
  });
  const credentials: UploadCredential[] = input.credentialRefs.map((ref) => {
    const secret = server.exportCredential(ref);
    if (!secret) throw new ShareError(0, "credential_missing", "Una credencial ya no existe en este equipo.");
    const name = all.find((c) => c.credential?.ref === ref)?.credential?.name;
    return { ref, credential: { ...secret, ...(name ? { name } : {}) } as unknown as UploadCredential["credential"] };
  });
  const body = {
    board: input.board,
    connections,
    credentials,
    confirm: { connectionIds: input.connectionIds, credentialRefs: input.credentialRefs },
    ...(input.thumbnail ? { thumbnail: input.thumbnail } : {}),
    ...(input.access ? { access: input.access } : {}),
    ...(input.invites ? { invites: input.invites } : {}),
    data: input.data,
  };
  const path = input.shareId ? `/api/shares/${encodeURIComponent(input.shareId)}/versions` : "/api/shares";
  const res = await fetch(sharingApi(input.server, () => null).base + path, {
    method: "POST",
    headers: { authorization: `Bearer ${input.token}`, "content-type": "application/json", ...(input.organization ? { [ORGANIZATION_HEADER]: input.organization } : {}) },
    body: JSON.stringify(body),
  }).catch(() => {
    throw new ShareError(0, "unreachable", "No se pudo contactar al servidor de compartir.");
  });
  if (res.ok) return res.json();
  const err = (await res.json().catch(() => null)) as ApiError | null;
  throw new ShareError(res.status, err?.error?.code ?? "http", err?.error?.message ?? `El servidor respondió ${res.status}.`, err?.error?.details);
}

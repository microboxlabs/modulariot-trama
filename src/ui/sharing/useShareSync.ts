import { useEffect, useRef, useSyncExternalStore } from "react";
import type { BoardDoc } from "../../board/document";
import type { LiveClient } from "../../live/client";
import { elsewhereOf } from "../../sharing/dialog";
import type { Sharing } from "../../sharing/session";
import { desktopQueries, ShareSync } from "../../sharing/sync";

/** While the open board is shared, sends the rows this computer reads for its `desktopQueries`, at most every `floorSeconds`. Focusing the window reads `desktopQueries` again. */
export function useShareSync(sharing: Sharing, doc: BoardDoc | null, live: LiveClient, floorSeconds: number) {
  const state = useSyncExternalStore(sharing.subscribe, sharing.get);
  const revision = useSyncExternalStore(sharing.subscribe, () => sharing.revision);
  const docRef = useRef(doc);
  docRef.current = doc;
  const boardId = doc?.id ?? null;
  const ready = state.status === "ready";

  useEffect(() => {
    const api = sharing.api;
    if (!api || !ready || !boardId) return;
    let alive = true;
    let sync: ShareSync | null = null;
    const onFocus = () => sync?.reload();
    void (async () => {
      try {
        const item = await api.shareOf(boardId);
        if (!alive || !item || elsewhereOf(item, sharing.organization(), [])) return;
        const reload = desktopQueries(api, item.id);
        const published = await reload();
        if (!alive) return;
        sync = new ShareSync({ api, shareId: item.id, published, reload, live, doc: () => docRef.current, everyMs: floorSeconds * 1000 });
        sync.start();
      } catch (e) {
        console.error("share_sync", e);
      }
    })();
    window.addEventListener("focus", onFocus);
    return () => {
      alive = false;
      sync?.stop();
      window.removeEventListener("focus", onFocus);
    };
  }, [sharing, ready, revision, boardId, live, floorSeconds]);
}

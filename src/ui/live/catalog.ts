import { useEffect, useState } from "react";
import { localServer, type Connection, type Operation } from "../../dashboard/server";

const operations = new Map<string, Promise<Operation[]>>();

/** The local server's connections, loaded once per mount. */
export function useConnections(): { list: Connection[] | null; error: string | null } {
  const [list, setList] = useState<Connection[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    localServer().listConnections().then(
      (l) => live && setList(l),
      (e) => live && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => { live = false; };
  }, []);
  return { list, error };
}

/** Operations of one connection, shared between the chips and the dialog for this session. */
export function useOperations(connectionId: string | undefined): Operation[] | null {
  const [list, setList] = useState<Operation[] | null>(null);
  useEffect(() => {
    if (!connectionId) {
      setList(null);
      return;
    }
    let live = true;
    let p = operations.get(connectionId);
    if (!p) {
      p = localServer().listOperations(connectionId);
      operations.set(connectionId, p);
      p.catch(() => operations.delete(connectionId));
    }
    p.then((l) => live && setList(l), () => live && setList([]));
    return () => { live = false; };
  }, [connectionId]);
  return list;
}

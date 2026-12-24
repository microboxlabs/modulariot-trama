// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BoardDoc, BoardQuery } from "../../board/document";
import type { LiveClient, QueryState } from "../../live/client";
import type { ShareDetail } from "../../sharing/contract";
import type { Sharing } from "../../sharing/session";
import { useShareSync } from "./useShareSync";

const query: BoardQuery = { connectionId: "c", kind: "SQL", statement: "select 1", parameters: [], refresh: { everySeconds: 30 } };
const doc = { id: "b_1", queries: { q_1: query } } as unknown as BoardDoc;
const READY = { status: "ready" };
const reading = { columns: ["v"], rows: [{ v: 1 }], at: "2026-12-24T10:00:00.000Z", rowCount: 1, truncated: false };
const live = {
  subscribe: () => () => {},
  state: (): QueryState => ({ key: "q_1", status: "vivo", paused: false, everySeconds: 30, origin: "live", reading }),
} as unknown as LiveClient;

const onRunner = { version: 1, desktopQueries: [], runnerQueries: [{ query: "q_1", runner: "R", runnerName: "Bodega" }] };
const onDesktop = { version: 1, desktopQueries: ["q_1"], runnerQueries: [] };

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

function Probe({ sharing }: Readonly<{ sharing: Sharing }>) {
  useShareSync(sharing, doc, live, 10);
  return null;
}

async function mount(details: object[]) {
  const api = {
    shareOf: vi.fn(async () => ({ id: "S" })),
    detail: vi.fn(async () => (details.length > 1 ? details.shift() : details[0]) as ShareDetail),
    publishedBoard: vi.fn(async () => doc),
    putData: vi.fn(async (_id: string, data: object) => Object.keys(data)),
  };
  const sharing = { api, subscribe: () => () => {}, get: () => READY, revision: 0, organization: () => null } as unknown as Sharing;
  await act(async () => root.render(<Probe sharing={sharing} />));
  return api;
}

describe("useShareSync", () => {
  it("sends a query that a runner ran at first, after the read one minute later", async () => {
    const api = await mount([onRunner, onDesktop]);
    await act(() => vi.advanceTimersByTimeAsync(59_000));
    expect(api.putData).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1_001));
    expect(api.detail).toHaveBeenCalledTimes(2);
    expect(api.putData).toHaveBeenCalledWith("S", { q_1: reading });
  });

  it("reads the queries to send again when the window gets focus, until the board closes", async () => {
    const api = await mount([onRunner, onDesktop]);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(api.putData).toHaveBeenCalledWith("S", { q_1: reading });
    act(() => root.unmount());
    window.dispatchEvent(new Event("focus"));
    expect(api.detail).toHaveBeenCalledTimes(2);
  });
});

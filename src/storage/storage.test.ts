import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { emptyBoard, isActiveBoard, noteNode } from "../board/document";
import { BoardStore } from "../board/store";
import { createStorage } from "./storage";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", {
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("board archiving", () => {
  it("preserves the content and identity through archive, edit and restore", async () => {
    const storage = createStorage("browser");
    const original = emptyBoard("Plan del proyecto");
    const note = noteNode(20, 30, 1);
    note.spec.text = "Contenido que debe conservarse";
    original.nodes[note.id] = note;
    original.frames.frame = { id: "frame", title: "Trabajo", x: 0, y: 0, w: 400, h: 300 };
    await storage.save(original);

    await storage.setArchived(original.id, true);
    const archived = await storage.load(original.id);
    expect(archived.archivedAt).toBeTruthy();
    expect(archived.nodes).toEqual(original.nodes);
    expect(archived.frames).toEqual(original.frames);
    expect(archived.createdAt).toBe(original.createdAt);
    expect((await storage.list()).filter(isActiveBoard)).toEqual([]);
    expect((await storage.list())[0].archivedAt).toBe(archived.archivedAt);

    const store = new BoardStore(archived);
    store.edit((board) => { board.title = "Plan revisado"; });
    await storage.save(store.get());
    expect((await storage.load(original.id)).archivedAt).toBe(archived.archivedAt);

    await storage.setArchived(original.id, false);
    const restored = await storage.load(original.id);
    expect(restored.archivedAt).toBeUndefined();
    expect(restored.id).toBe(original.id);
    expect(restored.title).toBe("Plan revisado");
    expect(restored.nodes).toEqual(original.nodes);
    expect((await storage.list()).filter(isActiveBoard).map((board) => board.id)).toEqual([original.id]);
  });

  it("does not create a board when archiving an unknown id", async () => {
    const storage = createStorage("browser");
    await expect(storage.setArchived("missing", true)).rejects.toThrow("No existe la pizarra");
    expect(await storage.list()).toEqual([]);
  });

  it("replaces an empty archive date and preserves archive state across stale saves", async () => {
    const storage = createStorage("browser");
    const original = { ...emptyBoard(), archivedAt: "" };
    await storage.save(original);
    const archiveDate = await storage.setArchived(original.id, true);
    expect(archiveDate).toBeTruthy();
    await storage.save({ ...original, title: "Edición anterior al archivo" });
    const archived = await storage.load(original.id);
    expect(archived.archivedAt).toBe(archiveDate);
    expect(archived.title).toBe("Edición anterior al archivo");
    expect(await storage.setArchived(original.id, true)).toBe(archiveDate);
    await storage.setArchived(original.id, false);
    await storage.save(archived);
    expect((await storage.load(original.id)).archivedAt).toBeUndefined();
  });

  it("archives desktop boards with a single native update", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    const original = emptyBoard("Pizarra del escritorio");
    vi.mocked(invoke).mockResolvedValueOnce("archive-date").mockResolvedValueOnce(null);
    const storage = createStorage("project-test");
    expect(await storage.setArchived(original.id, true)).toBe("archive-date");
    expect(await storage.setArchived(original.id, false)).toBeNull();
    expect(vi.mocked(invoke).mock.calls).toEqual([true, false].map((archived) => [
      "board_set_archived", { project: "project-test", id: original.id, archived, updatedAt: expect.any(String) },
    ]));
  });
});

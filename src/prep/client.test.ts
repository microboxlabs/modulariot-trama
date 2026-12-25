import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyBoard, type BoardDoc } from "../board/document";
import { prepNode } from "../board/prep";
import { PrepClient, STATE_DEBOUNCE_MS } from "./client";
import { prepError, type PrepTransport } from "./transport";
import type { PrepState, PrepUpdate, Recipe } from "./types";

const source = { name: "viajes_tms", title: "Viajes", origin: { type: "file" as const } };

function doc(title = "viajes_tms"): BoardDoc {
  const d = emptyBoard("Retornos");
  d.id = "b_1";
  d.nodes.s = { ...prepNode("source", { ...source, title }, 0, 0, 1), id: "s" };
  return d;
}

function fake() {
  let emit: (u: PrepUpdate) => void = () => {};
  const asked: Recipe[] = [];
  const transport = {
    state: vi.fn(async (_p: string, recipe: Recipe): Promise<PrepState> => {
      asked.push(recipe);
      return { board: recipe.board, nodes: { s: { status: "waiting_file" } }, engine: "ready" };
    }),
    listen: vi.fn(async (fn: (u: PrepUpdate) => void) => {
      emit = fn;
      return () => {};
    }),
    listenProgress: vi.fn(async () => () => {}),
    run: vi.fn(async () => ({ runId: "r1" })),
  } as unknown as PrepTransport;
  return { transport, asked, emit: (u: PrepUpdate) => emit(u) };
}

describe("PrepClient", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("asks the state once the open board's recipe stops changing, and not for a layout change", async () => {
    const f = fake();
    const client = PrepClient.create(f.transport, "p1");
    client.setDoc(doc("Uno"));
    client.setDoc(doc("Dos"));
    await vi.advanceTimersByTimeAsync(STATE_DEBOUNCE_MS);
    expect(f.asked.map((r) => r.nodes[0].spec.title)).toEqual(["Dos"]);
    expect(client.nodeState("b_1", "s")).toEqual({ status: "waiting_file" });
    const moved = doc("Dos");
    moved.nodes.s.x = 500;
    client.setDoc(moved);
    await vi.advanceTimersByTimeAsync(STATE_DEBOUNCE_MS);
    expect(f.asked).toHaveLength(1);
  });

  it("does not ask for a board without prep nodes", async () => {
    const f = fake();
    const client = PrepClient.create(f.transport, "p1");
    client.setDoc(emptyBoard());
    await vi.advanceTimersByTimeAsync(STATE_DEBOUNCE_MS);
    expect(f.asked).toEqual([]);
    expect(client.recipe()).toBeNull();
    await expect(client.run()).rejects.toMatchObject({ code: "no_recipe" });
  });

  it("applies updates of its project and tells its subscribers", async () => {
    const f = fake();
    const client = PrepClient.create(f.transport, "p1");
    await vi.advanceTimersByTimeAsync(0);
    const seen = vi.fn();
    client.subscribe(seen);
    const state: PrepState = { board: "b_9", nodes: { s: { status: "running" } }, engine: "ready" };
    f.emit({ project: "p2", board: "b_9", state });
    expect(client.state("b_9")).toBeUndefined();
    f.emit({ project: "p1", board: "b_9", state });
    expect(client.nodeState("b_9", "s")?.status).toBe("running");
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("keeps the recipe problems of the open board by node", () => {
    const f = fake();
    const client = PrepClient.create(f.transport, "p1");
    const d = doc();
    d.nodes.p = { ...prepNode("step", { name: "paso", title: "", technique: "clean", says: "", language: "sql", code: "" }, 0, 0, 2), id: "p" };
    client.setDoc(d);
    expect(client.problems("p").map((p) => p.code)).toEqual(["step_needs_input"]);
    expect(client.problems("s")).toEqual([]);
  });

  it("lets the open board take a table name whose board was deleted", async () => {
    const f = fake();
    const tables = async () => [{ name: "viajes", board: "b_2" }];
    const client = PrepClient.create({ ...f.transport, tables } as unknown as PrepTransport, "p1");
    const d = doc();
    d.nodes.t = { ...prepNode("table", { name: "viajes", description: "Una fila por viaje." }, 400, 0, 2), id: "t" };
    d.edges.e = { id: "e", from: "s", to: "t" };
    client.setDoc(d);
    await client.tables();
    const taken = () => client.problems("t").map((p) => p.code);
    expect(taken()).toEqual(["table_name_taken"]);
    client.setBoards(["b_1", "b_2"]);
    expect(taken()).toEqual(["table_name_taken"]);
    client.setBoards(["b_1"]);
    expect(taken()).toEqual([]);
    expect(client.recipeOf(d).problems).toEqual([]);
  });
});

describe("prepError", () => {
  it("reads the serialised { code, message } of a command", () => {
    expect(prepError(JSON.stringify({ code: "busy", message: "running" }))).toEqual({ code: "busy", message: "running" });
    expect(prepError("disk full")).toEqual({ code: "internal", message: "disk full" });
    expect(prepError(new Error("x"))).toEqual({ code: "internal", message: "x" });
  });
});

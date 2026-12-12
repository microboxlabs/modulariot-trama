// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { kind as plot } from "../../board/kinds/plot";
import type { MarkSpec } from "../../board/kinds/plot.schema";
import type { ColumnProfile } from "../../live/data";
import { MarksField } from "./MarksField";

const columns: ColumnProfile[] = [
  { name: "ts", type: "time", distinct: 80 },
  { name: "sensor", type: "text", distinct: 2 },
  { name: "v", type: "number", distinct: 60 },
];

let host: HTMLElement;
let root: Root;
let marks: MarkSpec[];

function Harness({ start }: Readonly<{ start: MarkSpec[] }>) {
  const [value, setValue] = useState(start);
  marks = value;
  return <MarksField marks={value} columns={columns} onChange={setValue} />;
}

const mount = (start: unknown[]) => act(() => root.render(<Harness start={plot.schema.parse({ marks: start }).marks} />));
const click = (el: Element | null | undefined) => act(() => (el as HTMLElement).click());
const choose = (select: HTMLSelectElement, value: string) =>
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
const byLabel = <T extends Element>(label: string) => [...host.querySelectorAll<T>(`[aria-label="${label}"]`)];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("MarksField", () => {
  it("adds a bar first and a line after it, from the columns", () => {
    mount([]);
    const add = [...host.querySelectorAll("button")].find((b) => b.textContent === "Agregar marca");
    click(add);
    click(add);
    expect(marks.map((m) => [m.type, "x" in m && m.x, "y" in m && m.y])).toEqual([["bar", "ts", "v"], ["line", "ts", "v"]]);
    expect(plot.schema.safeParse({ marks }).success).toBe(true);
  });

  it("stacks and unstacks the series of an area", () => {
    mount([{ type: "area", x: "ts", y: "v", series: "sensor", stack: false }]);
    const box = host.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(box?.checked).toBe(false);
    click(box);
    expect(marks[0]).toMatchObject({ type: "area", stack: true });
  });

  it("keeps the columns when the type of a mark changes", () => {
    mount([{ type: "line", x: "ts", y: "v", series: "sensor" }]);
    choose(byLabel<HTMLSelectElement>("Marca")[0], "area");
    expect(marks[0]).toEqual({ type: "area", x: "ts", y: "v", series: "sensor", stack: true });
    choose(byLabel<HTMLSelectElement>("Marca")[0], "rule");
    expect(plot.schema.safeParse({ marks }).success).toBe(true);
  });

  it("removes a mark", () => {
    mount([{ type: "line", x: "ts", y: "v" }, { type: "rule", y: 3 }]);
    click(host.querySelector(".rule-remove"));
    expect(marks.map((m) => m.type)).toEqual(["rule"]);
  });
});

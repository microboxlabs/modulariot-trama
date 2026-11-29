import { describe, expect, it } from "vitest";
import { cellText, operationId, parametersFrom, parseValue } from "./Operations";

describe("operationId", () => {
  it("makes a readable unique id from the name", () => {
    expect(operationId("Viajes por día", [])).toBe("viajes-por-dia");
    expect(operationId("Viajes por día", ["viajes-por-dia"])).toBe("viajes-por-dia-2");
    expect(operationId("¿?", [])).toBeUndefined();
  });
});

describe("parameters", () => {
  it("parses typed values and fixed values", () => {
    expect(parseValue("number", "4.5")).toBe(4.5);
    expect(parseValue("number", "x")).toBeUndefined();
    expect(parseValue("boolean", "Sí")).toBe(true);
    expect(parametersFrom([{ name: " cliente ", type: "string", required: true, fixed: "c-1" }])).toEqual([{ name: "cliente", type: "string", const: "c-1" }]);
    expect(parametersFrom([{ name: "n", type: "number", required: false, fixed: "x" }])).toMatch("valor fijo");
    expect(parametersFrom([{ name: "", type: "string", required: true, fixed: "" }])).toEqual([]);
  });

  it("shows cells as text", () => {
    expect(cellText(null)).toBe("—");
    expect(cellText([1, "a"])).toBe("1, a");
    expect(cellText(false)).toBe("no");
  });
});

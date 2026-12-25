import { describe, expect, it } from "vitest";
import { tickText, withUnit } from "./format";

describe("tickText", () => {
  const axis = (ticks: number[]) => ticks.map((t) => tickText(t, ticks));

  it("writes every tick of an axis in the unit of its largest one", () => {
    expect(axis([0, 5000, 10000, 15000])).toEqual(["0", "5.000", "10.000", "15.000"]);
    expect(axis([0, 200000, 400000])).toEqual(["0", "200.000", "400.000"]);
    expect(axis([0, 500, 1000, 1500, 2000])).toEqual(["0", "500", "1.000", "1.500", "2.000"]);
    expect(axis([0, 5e5, 1e6, 1.5e6])).toEqual(["0", "0,5 M", "1,0 M", "1,5 M"]);
  });

  it("gives decimals only when the step needs them", () => {
    expect(axis([0, 0.5, 1, 1.5])).toEqual(["0,0", "0,5", "1,0", "1,5"]);
    expect(axis([35, 40, 45, 50])).toEqual(["35", "40", "45", "50"]);
  });
});

describe("withUnit", () => {
  it("writes the peso sign before the number", () => {
    expect(withUnit("1.234", "$")).toBe("$1.234");
    expect(withUnit("−1.234", "$")).toBe("−$1.234");
    expect(withUnit("82,3", "días")).toBe("82,3 días");
  });

  it("writes a count of one in the singular", () => {
    const one = (unit: string) => withUnit("1", unit);
    expect(["proveedores", "posiciones", "oportunidades", "materiales", "clientes", "días", "meses", "veces"].map(one)).toEqual([
      "1 proveedor", "1 posición", "1 oportunidad", "1 material", "1 cliente", "1 día", "1 mes", "1 vez",
    ]);
    expect(withUnit("1,0", "días")).toBe("1,0 días");
    expect(withUnit("2", "proveedores")).toBe("2 proveedores");
    expect(withUnit("1", "MM$")).toBe("1 MM$");
  });
});

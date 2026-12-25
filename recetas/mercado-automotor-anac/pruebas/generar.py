#!/usr/bin/env python3
"""Fictional sales in the columns of the ANAC market file: the recipe's example rows and
pruebas/mercado-ficticio.csv. Brands and models are invented.

    python3 generar.py             writes mercado-ficticio.csv next to this file
    python3 generar.py --ejemplo   prints the rows as the example of receta.json
"""

import csv
import json
import sys
from pathlib import Path

MONTHS = ["2026-08-01", "2026-09-01", "2026-10-01", "2026-11-01"]

# Units per month in MONTHS order; None: no sales of the brand in that segment that month.
BRANDS = {
    ("SUV", "ARVENA"): [240, 270, 300, 250],
    ("SUV", "BOLTERA"): [320, 360, 420, 450],
    ("SUV", "CALIXTA"): [240, 270, 280, 300],
    ("Camionetas", "BOLTERA"): [240, 300, 300, 290],
    ("Camionetas", "DORAVI"): [160, 200, 200, 210],
    ("Pasajeros", "ARVENA"): [160, 180, 160, 180],
    ("Pasajeros", "CALIXTA"): [120, None, 120, 100],
    ("Pasajeros", "FENDRA"): [120, 220, 120, 120],
    ("Comerciales", "DORAVI"): [100, 100, 100, 120],
    ("Comerciales", "FENDRA"): [80, 80, 80, 70],
    ("Comerciales", "OTROS"): [20, 20, 20, 10],
}

# Models of the last month: segment, brand, model, units.
MODELS = [
    ("SUV", "BOLTERA", "PEUMO", 300),
    ("SUV", "CALIXTA", "QUILLAY", 200),
    ("SUV", "ARVENA", "ULMO", 150),
    ("Camionetas", "BOLTERA", "RAULI", 290),
    ("Camionetas", "DORAVI", "COIGUE", 160),
    ("Pasajeros", "ARVENA", "MAITEN", 180),
    ("Comerciales", "DORAVI", "TEPA", 120),
]

COLUMNS = ["periodo", "marca", "segmento", "modelo", "unidades"]


def rows():
    out = []
    for i, month in enumerate(MONTHS):
        for (segment, brand), units in BRANDS.items():
            if units[i] is not None:
                out.append([month, brand, segment, None, units[i]])
    for segment, brand, model, units in MODELS:
        out.append([MONTHS[-1], brand, segment, model, units])
    return out


def main():
    if "--ejemplo" in sys.argv[1:]:
        print(",\n".join(json.dumps(r, ensure_ascii=False) for r in rows()))
        return
    path = Path(__file__).with_name("mercado-ficticio.csv")
    with path.open("w", newline="", encoding="utf-8") as f:
        w = csv.writer(f, lineterminator="\n")
        w.writerow(COLUMNS)
        w.writerows(["" if v is None else v for v in r] for r in rows())
    print(f"{path}: {len(rows())} rows")


if __name__ == "__main__":
    main()

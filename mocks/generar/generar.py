#!/usr/bin/env python3
"""Writes the simulated data of the Trama recipes into mocks/datos/ and the planted findings
into mocks/generar/hechos.md.

Company A, Velmora Automotriz (simulada): vehicle importer on SAP S/4HANA and Salesforce, plus
a file of market registrations. Company B, Suministros Tornavela (simulada): industrial
supplies distributor on Odoo 17. Standard library only, fixed seed: every run writes the
same files.

    python3 mocks/generar/generar.py
"""

from __future__ import annotations

import calendar
import json
import math
import random
import sys
import unicodedata
from collections import defaultdict, deque
from datetime import date, datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import esquemas  # noqa: E402

SEED = 20261222
START = date(2025, 1, 1)
CUTOFF = date(2026, 12, 22)
MARKET_LAST = (2026, 11)
MOCKS = Path(__file__).resolve().parents[1]
DATOS = MOCKS / "datos"
HECHOS = MOCKS / "generar" / "hechos.md"
IVA = 0.19


# ---------------------------------------------------------------- helpers


def month_list(first, last):
    y, m = first
    out = []
    while (y, m) <= last:
        out.append((y, m))
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    return out


MONTHS = month_list((2025, 1), (2026, 12))


def month_end(y, m):
    return date(y, m, calendar.monthrange(y, m)[1])


def month_days(y, m):
    """Days of the month inside the data window."""
    return (min(month_end(y, m), CUTOFF) - date(y, m, 1)).days + 1


def mindex(y, m):
    return (y - 2025) * 12 + (m - 1)


def poisson(rng, lam):
    if lam <= 0:
        return 0
    if lam < 30:
        limit, k, p = math.exp(-lam), 0, 1.0
        while True:
            p *= rng.random()
            if p <= limit:
                return k
            k += 1
    return max(0, int(round(rng.gauss(lam, math.sqrt(lam)))))


def pick(rng, weights):
    total = sum(weights.values())
    r = rng.random() * total
    acc = 0.0
    for k, w in weights.items():
        acc += w
        if r < acc:
            return k
    return k


def norm(s):
    return "".join(c for c in unicodedata.normalize("NFD", s) if unicodedata.category(c) != "Mn").upper()


def rand_day(rng, y, m):
    """A day of the month inside the window, Monday to Saturday."""
    n = month_days(y, m)
    d = date(y, m, 1)
    for _ in range(12):
        d = date(y, m, 1) + timedelta(days=rng.randrange(n))
        if d.weekday() < 6:
            return d
    return d


def write_jsonl(path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False, separators=(",", ":")) + "\n")


def write_json(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")


def iso(d):
    return d.isoformat() if d else None


def dt0(d):
    """A date as the midnight UTC datetime of an Edm.DateTime without the date display format."""
    return f"{d.isoformat()}T00:00:00Z" if d else None


def sf_dt(t):
    return t.strftime("%Y-%m-%dT%H:%M:%SZ") if t else None


def odoo_dt(t):
    return t.strftime("%Y-%m-%d %H:%M:%S") if t else None


def money(x):
    return round(x)


def pct(x, d=1):
    return f"{x * 100:.{d}f} %"


def clp(x):
    return f"{round(x):,}".replace(",", ".")


B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
SF_SUFFIX = "ABCDEFGHIJKLMNOPQRSTUVWXYZ012345"


def sf_id(prefix, n):
    """An 18-character Salesforce Id: 15 characters and the case-safe suffix."""
    body = ""
    for _ in range(10):
        body = B62[n % 62] + body
        n //= 62
    base = prefix + "Vm" + body
    suffix = ""
    for i in range(3):
        chunk = base[i * 5:(i + 1) * 5]
        bits = sum(1 << j for j, c in enumerate(chunk) if "A" <= c <= "Z")
        suffix += SF_SUFFIX[bits]
    return base + suffix


class Facts:
    """Collects the planted findings for hechos.md."""

    def __init__(self):
        self.sections = []

    def add(self, title, lines):
        self.sections.append((title, lines))

    def write(self):
        out = [
            "# Planted findings",
            "",
            "Written by `generar.py` from the same records it writes to `mocks/datos/`. "
            f"Cut-off date {CUTOFF.isoformat()}. Amounts in CLP. Recipes run on this data must reproduce these figures.",
            "",
        ]
        for title, lines in self.sections:
            out += [f"## {title}", ""] + lines + [""]
        HECHOS.write_text("\n".join(out), encoding="utf-8")


FACTS = Facts()

# ---------------------------------------------------------------- Chile

# SAP region code, name (Salesforce BillingState), registry name, share of new-vehicle sales, city, plant
REGIONES = [
    ("15", "Arica y Parinacota", "ARICA Y PARINACOTA", 0.010, "Arica", "1200"),
    ("01", "Tarapacá", "TARAPACA", 0.025, "Iquique", "1200"),
    ("02", "Antofagasta", "ANTOFAGASTA", 0.060, "Antofagasta", "1200"),
    ("03", "Atacama", "ATACAMA", 0.020, "Copiapó", "1200"),
    ("04", "Coquimbo", "COQUIMBO", 0.045, "La Serena", "1100"),
    ("05", "Valparaíso", "VALPARAISO", 0.090, "Viña del Mar", "1100"),
    ("13", "Metropolitana de Santiago", "METROPOLITANA", 0.440, "Santiago", "1100"),
    ("06", "Libertador General Bernardo O'Higgins", "LIBERTADOR B. O'HIGGINS", 0.050, "Rancagua", "1100"),
    ("07", "Maule", "MAULE", 0.050, "Talca", "1100"),
    ("16", "Ñuble", "NUBLE", 0.020, "Chillán", "1300"),
    ("08", "Biobío", "BIOBIO", 0.080, "Concepción", "1300"),
    ("09", "La Araucanía", "LA ARAUCANIA", 0.040, "Temuco", "1300"),
    ("14", "Los Ríos", "LOS RIOS", 0.015, "Valdivia", "1300"),
    ("10", "Los Lagos", "LOS LAGOS", 0.040, "Puerto Montt", "1300"),
    ("11", "Aysén del General Carlos Ibáñez del Campo", "AYSEN", 0.005, "Coyhaique", "1300"),
    ("12", "Magallanes y de la Antártica Chilena", "MAGALLANES", 0.010, "Punta Arenas", "1300"),
]
REG = {r[0]: r for r in REGIONES}
MINING = {"01", "02", "03"}
FARMING = {"06", "07", "16", "09", "14", "10", "11", "12"}
PLANTS = {"1100": "Centro Pudahuel", "1200": "Centro Antofagasta", "1300": "Centro Talcahuano"}
BIOBIO = "08"

AVES = [
    "Tiuque", "Queltehue", "Chincol", "Loica", "Diuca", "Tenca", "Huala", "Pidén", "Tagua", "Zorzal",
    "Jote", "Caiquén", "Cachaña", "Bandurria", "Pitío", "Peuco", "Chuncho", "Tucúquere", "Chercán",
    "Cometocino", "Run-run", "Fío-fío", "Rara", "Churrete", "Perdicita", "Becacina", "Codorniz",
    "Pilpilén", "Cormorán", "Piquero", "Golondrina", "Picaflor", "Colilarga", "Rayadito", "Chirigüe",
    "Trile", "Siete Colores", "Canastero", "Minero", "Dormilona", "Bailarín", "Tórtola", "Chuncho Austral",
    "Carpintero", "Concón", "Nuco", "Lechuza", "Halcón Perdiguero", "Aguilucho", "Cernícalo",
]
ARBOLES = [
    "Quillay", "Peumo", "Boldo", "Litre", "Maitén", "Molle", "Ulmo", "Coigüe", "Raulí", "Lenga",
    "Ñirre", "Arrayán", "Canelo", "Tepa", "Mañío", "Luma", "Avellano", "Notro", "Tineo", "Lingue",
    "Belloto", "Pimiento", "Algarrobo", "Tamarugo", "Chañar", "Espino", "Huingán", "Corcolén",
]

# ---------------------------------------------------------------- vehicles

SEGMENTOS = {
    # SAP ProductGroup: registry name, label
    "SUV": ("SUV", "SUV"),
    "SEDAN": ("SEDAN", "Sedán"),
    "HATCH": ("HATCHBACK", "Hatchback"),
    "PICKUP": ("PICK UP", "Pickup"),
    "CAMLIV": ("CAMION LIVIANO", "Camión liviano"),
}
MARCAS = {"ORV": "Orvik", "TAR": "Taruka", "MIR": "Mirlo"}
FABRICAS = {"ORV": "Orvik Motor Works", "TAR": "Taruka Industrial", "MIR": "Mirlo Automobile Group"}

# brand, model code, model, segment, weight in brand and segment, versions (text, list price in millions CLP, net of IVA)
MODELOS = [
    ("ORV", "FJO", "Fjord", "SUV", 0.45, [("1.5 MT", 15.9), ("1.5 CVT", 17.4)]),
    ("ORV", "TUN", "Tundra", "SUV", 0.33, [("1.5T AT", 21.9)]),
    ("ORV", "GLA", "Glaciar", "SUV", 0.22, [("2.2 Diésel MT", 27.5), ("2.0 Híbrido AT", 30.9)]),
    ("ORV", "POL", "Polar", "SEDAN", 1.0, [("1.6 MT", 13.4), ("1.6 AT", 14.6)]),
    ("ORV", "NOV", "Nova", "HATCH", 1.0, [("1.2 MT", 10.2)]),
    ("ORV", "KRA", "Kran", "PICKUP", 0.70, [("2.4 Diésel MT 4x2", 19.8), ("2.4 Diésel MT 4x4", 22.6)]),
    ("ORV", "KRM", "Kran Max", "PICKUP", 0.30, [("2.8 Diésel AT 4x4", 27.9)]),
    ("ORV", "VEK", "Vektor", "CAMLIV", 1.0, [("3.0 Diésel MT", 29.5)]),
    ("TAR", "PUN", "Puna", "SUV", 0.45, [("1.5 MT", 14.9)]),
    ("TAR", "ALT", "Altiplano", "SUV", 0.25, [("2.0 AT 4x4", 24.9)]),
    ("TAR", "SAL", "Salar", "SUV", 0.30, [("1.5T CVT", 19.5)]),
    ("TAR", "LOA", "Loa", "SEDAN", 1.0, [("1.5 MT", 12.6)]),
    ("TAR", "CHA", "Chañar", "HATCH", 1.0, [("1.3 MT", 9.8)]),
    ("TAR", "ROC", "Roca", "PICKUP", 0.65, [("2.5 Diésel MT 4x2", 18.9), ("2.5 Diésel MT 4x4", 21.7)]),
    ("TAR", "COB", "Cobre", "PICKUP", 0.35, [("2.8 Diésel MT 4x4", 25.6)]),
    ("TAR", "C35", "Cargo 35", "CAMLIV", 0.60, [("3.0 Diésel MT", 27.8)]),
    ("TAR", "C50", "Cargo 50", "CAMLIV", 0.40, [("3.9 Diésel MT", 33.9)]),
    ("MIR", "URB", "Urba", "HATCH", 0.55, [("1.2 MT", 9.4), ("1.2 CVT", 10.6)]),
    ("MIR", "PIC", "Pico", "HATCH", 0.45, [("1.0 MT", 8.6)]),
    ("MIR", "ALB", "Alba", "SEDAN", 0.50, [("1.5 CVT", 13.2)]),
    ("MIR", "CIE", "Cielo", "SEDAN", 0.50, [("1.6 MT", 14.1), ("1.6 CVT", 15.3)]),
    ("MIR", "VUE", "Vuelo", "SUV", 0.35, [("1.5 CVT", 17.9)]),
    ("MIR", "NID", "Nido", "SUV", 0.25, [("1.5T AT", 20.4)]),
    ("MIR", "PLU", "Pluma", "SUV", 0.40, [("1.2T MT", 13.9)]),
    ("MIR", "FAR", "Faro", "PICKUP", 1.0, [("2.4 Diésel MT 4x4", 21.2)]),
]

OURS = {  # share of each own brand in each segment
    "SUV": {"ORV": 0.045, "TAR": 0.022, "MIR": 0.025},
    "SEDAN": {"ORV": 0.030, "TAR": 0.020, "MIR": 0.045},
    "HATCH": {"ORV": 0.022, "TAR": 0.018, "MIR": 0.055},
    "PICKUP": {"ORV": 0.035, "TAR": 0.070, "MIR": 0.012},
    "CAMLIV": {"ORV": 0.035, "TAR": 0.085},
}
COMP_W = {  # relative weight of each competitor in each segment
    "SUV": {"Andra": 15, "Bexo": 12, "Corvan": 3, "Delmar": 12, "Estelar": 5, "Fiora": 8, "Hakon": 8, "Kalma": 10},
    "SEDAN": {"Andra": 14, "Bexo": 14, "Delmar": 10, "Estelar": 12, "Fiora": 6},
    "HATCH": {"Andra": 12, "Bexo": 14, "Estelar": 14, "Kalma": 16},
    "PICKUP": {"Andra": 16, "Corvan": 20, "Hakon": 10, "Iberna": 9},
    "CAMLIV": {"Corvan": 18, "Iberna": 22, "Andra": 8},
}
COMP_MODELOS = {
    "Andra": [("SIERRA", "SUV"), ("RUTA", "SUV"), ("PRISMA", "SEDAN"), ("ONDA", "HATCH"), ("TORO", "PICKUP"), ("CARGUERO", "CAMLIV")],
    "Bexo": [("B3", "HATCH"), ("B5", "SEDAN"), ("BX4", "SUV"), ("BX7", "SUV")],
    "Corvan": [("TITAN", "PICKUP"), ("TITAN PRO", "PICKUP"), ("CARGA", "CAMLIV"), ("MONTES", "SUV")],
    "Delmar": [("COSTA", "SUV"), ("BAHIA", "SUV"), ("MAREA", "SEDAN")],
    "Estelar": [("LIRA", "HATCH"), ("VEGA", "SEDAN"), ("ORION", "SUV")],
    "Fiora": [("F30", "SUV"), ("F50", "SUV"), ("F20", "SEDAN")],
    "Hakon": [("NORD", "SUV"), ("FJELL", "SUV"), ("VIKING", "PICKUP")],
    "Iberna": [("ATLAS", "CAMLIV"), ("TAJO", "CAMLIV"), ("DUERO", "PICKUP")],
    "Kalma": [("ZEN", "HATCH"), ("KAI", "HATCH"), ("SORA", "SUV")],
}
COMP_VERSIONES = {
    "SUV": ["1.5 CVT", "2.0 HIBRIDO AT"],
    "SEDAN": ["1.6 MT", "1.6 CVT"],
    "HATCH": ["1.2 MT", "1.4 CVT"],
    "PICKUP": ["2.4 DIESEL MT 4X2", "2.4 DIESEL MT 4X4"],
    "CAMLIV": ["3.0 DIESEL MT"],
}
FLEET_SHARE = {"SUV": 0.08, "SEDAN": 0.10, "HATCH": 0.06, "PICKUP": 0.30, "CAMLIV": 0.45}
SEASON = {1: 1.08, 2: 0.92, 3: 1.02, 4: 0.95, 5: 0.97, 6: 0.93, 7: 0.98, 8: 1.00, 9: 0.94, 10: 1.03, 11: 1.05, 12: 1.13}
MARKET_MONTHLY = 30000

# Planted: Glaciar and Cielo lose their older version.
SHIFTS = {
    ("ORV", "GLA"): (0, 0.70, 0.22, (2026, 7)),
    ("MIR", "CIE"): (0, 0.60, 0.18, (2026, 6)),
}


class Material:
    def __init__(self, brand, mcode, model, seg, mweight, idx, version, price):
        self.brand, self.mcode, self.model, self.seg = brand, mcode, model, seg
        self.mweight, self.idx, self.version = mweight, idx, version
        self.code = f"{brand}-{mcode}-{idx + 1:02d}"
        self.description = f"{MARCAS[brand]} {model} {version}"
        self.list_price = price * 1_000_000
        self.dealer_price = round(self.list_price * 0.88, -3)
        self.cost = round(self.list_price * 0.73, -3)


MATERIALS = []
for _b, _mc, _model, _seg, _w, _versions in MODELOS:
    for _i, (_v, _p) in enumerate(_versions):
        MATERIALS.append(Material(_b, _mc, _model, _seg, _w, _i, _v, _p))
MAT = {m.code: m for m in MATERIALS}


def version_share(mat, y, m, nversions):
    if nversions == 1:
        return 1.0
    shift = SHIFTS.get((mat.brand, mat.mcode))
    if not shift:
        base = {"FJO": 0.55, "POL": 0.5, "KRA": 0.45, "ROC": 0.4, "URB": 0.5}.get(mat.mcode, 0.5)
        return base if mat.idx == 0 else 1 - base
    idx_old, start, end, (ey, em) = shift
    t = mindex(y, m)
    t0, t1 = mindex(2026, 1), mindex(ey, em)
    if t < t0:
        old = start
    elif t >= t1:
        old = end
    else:
        first = start - 0.08
        old = first + (end - first) * (t - t0) / (t1 - t0)
    return old if mat.idx == idx_old else 1 - old


def seg_share(y, m):
    t = mindex(y, m) / 23
    raw = {
        "SUV": 0.45 + 0.04 * t,
        "SEDAN": 0.135 - 0.03 * t,
        "HATCH": 0.145 - 0.01 * t,
        "PICKUP": 0.19,
        "CAMLIV": 0.08,
    }
    s = sum(raw.values())
    return {k: v / s for k, v in raw.items()}


def region_weights():
    out = {}
    for seg in SEGMENTOS:
        raw = {}
        for code, _n, _r, w, _c, _p in REGIONES:
            k = 1.0
            if seg == "PICKUP":
                k = 1.9 if code in MINING else 1.35 if code in FARMING else 0.65 if code == "13" else 1.0
            elif seg == "CAMLIV":
                k = 1.5 if code in MINING else 1.1 if code == "13" else 1.0
            elif seg in ("SUV", "SEDAN", "HATCH") and code == "13":
                k = 1.08
            raw[code] = w * k
        s = sum(raw.values())
        out[seg] = {k: v / s for k, v in raw.items()}
    return out


def mining_pickup_factor(code, seg, y, m):
    if seg == "PICKUP" and code in MINING and y == 2026:
        return 1.12 + 0.03 * (m - 1)
    return 1.0


def biobio_factor(code, seg, y, m):
    """Planted: own brands lose the SUV segment of Biobío in 2026 while Hakon gains it."""
    if code != BIOBIO or seg != "SUV" or y < 2026:
        return 1.0, 1.0
    t = min(m - 1, 10) / 10
    return 1 - 0.55 * t, 1 + 1.1 * t


def build_market(rng):
    """Expected and registered new vehicles per month, region, brand, model and version."""
    rw = region_weights()
    mult = {}
    for b in list(MARCAS) + list(COMP_MODELOS):
        for code in REG:
            mult[(b, code)] = rng.uniform(0.75, 1.25)
    comp_versions = {}
    for brand, models in COMP_MODELOS.items():
        for model, seg in models:
            vs = COMP_VERSIONES[seg]
            comp_versions[(brand, model)] = vs if len(vs) == 1 or rng.random() < 0.6 else [vs[0]]
    ours_expected = {}  # (y, m) -> {(region, material code): expected}
    rows = []
    for y, m in MONTHS:
        total = MARKET_MONTHLY * SEASON[m] * (1.03 if y == 2026 else 1.0)
        shares = seg_share(y, m)
        ours_month = defaultdict(float)
        for seg in SEGMENTOS:
            for code in REG:
                cell = total * shares[seg] * rw[seg][code] * mining_pickup_factor(code, seg, y, m)
                f_ours, f_hakon = biobio_factor(code, seg, y, m)
                own = {b: s * mult[(b, code)] * f_ours for b, s in OURS[seg].items()}
                rest = 1 - sum(own.values())
                comp_raw = {c: w * mult[(c, code)] * (f_hakon if c == "Hakon" else 1.0) for c, w in COMP_W[seg].items()}
                csum = sum(comp_raw.values())
                brand_share = dict(own)
                for c, w in comp_raw.items():
                    brand_share[c] = rest * w / csum
                for b, bs in brand_share.items():
                    if b in MARCAS:
                        mats = [x for x in MATERIALS if x.brand == b and x.seg == seg]
                        nv = defaultdict(int)
                        for x in mats:
                            nv[x.mcode] += 1
                        for x in mats:
                            e = cell * bs * x.mweight * version_share(x, y, m, nv[x.mcode])
                            ours_month[(code, x.code)] += e
                            if (y, m) <= MARKET_LAST:
                                q = poisson(rng, e)
                                if q:
                                    rows.append((y, m, code, MARCAS[b].upper(), norm(x.model), norm(x.version), seg, q))
                    else:
                        models = [mo for mo, s in COMP_MODELOS[b] if s == seg]
                        for mo in models:
                            vs = comp_versions[(b, mo)]
                            for vi, v in enumerate(vs):
                                if len(vs) == 1:
                                    vsh = 1.0
                                elif seg == "SUV":
                                    hyb = 0.3 + 0.2 * mindex(y, m) / 23
                                    vsh = hyb if "HIBRIDO" in v else 1 - hyb
                                else:
                                    vsh = 0.6 if vi == 0 else 0.4
                                e = cell * bs / len(models) * vsh
                                if (y, m) <= MARKET_LAST:
                                    q = poisson(rng, e)
                                    if q:
                                        rows.append((y, m, code, b.upper(), mo, v, seg, q))
        ours_expected[(y, m)] = ours_month
    return ours_expected, rows


def write_market(rows):
    path = DATOS / "mercado" / "inscripciones.csv"
    path.parent.mkdir(parents=True, exist_ok=True)
    rows = sorted(rows, key=lambda r: (r[0], r[1], [x[0] for x in REGIONES].index(r[2]), r[3], r[4], r[5]))
    with path.open("w", encoding="utf-8", newline="") as f:
        f.write("Año;Mes;Región;Marca;Modelo;Versión;Segmento;Inscripciones\n")
        for y, m, code, brand, model, version, seg, q in rows:
            f.write(f"{y};{m};{REG[code][2]};{brand};{model};{version};{SEGMENTOS[seg][0]};{q}\n")
    return rows


MIN_CELL = 2000


def market_facts(rows):
    own = {b.upper() for b in MARCAS.values()}

    def share(region, seg, months, brands):
        tot = sum(r[7] for r in rows if r[2] == region and r[6] == seg and (r[0], r[1]) in months)
        part = sum(r[7] for r in rows if r[2] == region and r[6] == seg and (r[0], r[1]) in months and r[3] in brands)
        return part / tot if tot else 0.0, tot

    q25 = {(2025, 9), (2025, 10), (2025, 11)}
    q26 = {(2026, 9), (2026, 10), (2026, 11)}
    ours25, tot25 = share(BIOBIO, "SUV", q25, own)
    ours26, tot26 = share(BIOBIO, "SUV", q26, own)
    hak25, _ = share(BIOBIO, "SUV", q25, {"HAKON"})
    hak26, _ = share(BIOBIO, "SUV", q26, {"HAKON"})
    # every segment x region where our combined share fell more than 2 points (markets of 2,000 or more units)
    drops = []
    for code in REG:
        for seg in SEGMENTOS:
            a, ta = share(code, seg, q25, own)
            b, tb = share(code, seg, q26, own)
            if tb >= MIN_CELL and (a - b) > 0.02:
                drops.append((REG[code][2], SEGMENTOS[seg][0], a, b, tb))
    jan_nov = lambda y: {(y, mm) for mm in range(1, 12)}
    def pickups(regions, y):
        return sum(r[7] for r in rows if r[6] == "PICKUP" and r[2] in regions and (r[0], r[1]) in jan_nov(y))
    rest = set(REG) - MINING
    mine25, mine26 = pickups(MINING, 2025), pickups(MINING, 2026)
    rest25, rest26 = pickups(rest, 2025), pickups(rest, 2026)

    def vmix(model, version, months):
        tot = sum(r[7] for r in rows if r[4] == model and (r[0], r[1]) in months)
        part = sum(r[7] for r in rows if r[4] == model and r[5] == version and (r[0], r[1]) in months)
        return part / tot if tot else 0.0

    y25 = {(2025, mm) for mm in range(1, 13)}
    h2 = {(2026, mm) for mm in range(7, 12)}
    lines = [
        f"File `mercado/inscripciones.csv`: {len(rows)} rows, {sum(r[7] for r in rows)} registrations, "
        f"months 2025-01 to {MARKET_LAST[0]}-{MARKET_LAST[1]:02d}. Own brands ORVIK, TARUKA, MIRLO; nine competitors.",
        "",
        "| Finding | Before | After |",
        "| --- | --- | --- |",
        f"| Own brands' share of SUV in BIOBIO (Sep-Nov) | {pct(ours25)} of {tot25} | {pct(ours26)} of {tot26} |",
        f"| HAKON share of SUV in BIOBIO (Sep-Nov) | {pct(hak25)} | {pct(hak26)} |",
        f"| Pickups registered in TARAPACA, ANTOFAGASTA, ATACAMA (Jan-Nov) | {mine25} | {mine26} ({pct(mine26 / mine25 - 1)}) |",
        f"| Pickups registered in the other regions (Jan-Nov) | {rest25} | {rest26} ({pct(rest26 / rest25 - 1)}) |",
        f"| GLACIAR registrations that are 2.2 DIESEL MT (2025 vs Jul-Nov 2026) | {pct(vmix('GLACIAR', '2.2 DIESEL MT', y25))} | {pct(vmix('GLACIAR', '2.2 DIESEL MT', h2))} |",
        f"| CIELO registrations that are 1.6 MT (2025 vs Jul-Nov 2026) | {pct(vmix('CIELO', '1.6 MT', y25))} | {pct(vmix('CIELO', '1.6 MT', h2))} |",
        "",
        "Segment x region cells where the own brands' combined share fell more than 2 points, Sep-Nov 2026 against Sep-Nov 2025, "
        f"markets of {MIN_CELL} units or more in Sep-Nov 2026:",
        "",
        "| Region | Segment | Share 2025 | Share 2026 | Market 2026 |",
        "| --- | --- | --- | --- | --- |",
    ] + [f"| {r} | {s} | {pct(a)} | {pct(b)} | {t} |" for r, s, a, b, t in drops]
    FACTS.add("Market registrations", lines)
    return {"biobio_ours": (ours25, ours26), "drops": drops}


# ---------------------------------------------------------------- SAP S/4HANA (Velmora)

DEALERS_PER_REGION = {"15": 1, "01": 1, "02": 2, "03": 1, "04": 2, "05": 3, "13": 10, "06": 2, "07": 2,
                      "16": 1, "08": 3, "09": 2, "14": 1, "10": 2, "11": 1, "12": 1}
SLOW_DEALER = "Automotora Tiuque"
FLOTAS = [
    ("Servicios Mineros Canastero", "02", "MINE", {"PICKUP": 0.75, "CAMLIV": 0.25}),
    ("Contratista Minero Trile", "02", "MINE", {"PICKUP": 0.8, "CAMLIV": 0.2}),
    ("Montajes Dormilona", "02", "MINE", {"PICKUP": 0.6, "CAMLIV": 0.4}),
    ("Servicios Mineros Tórtola", "01", "MINE", {"PICKUP": 0.8, "SUV": 0.2}),
    ("Arriendos Siete Colores", "03", "RENT", {"PICKUP": 0.6, "SUV": 0.4}),
    ("Perforaciones Bailarín", "03", "MINE", {"PICKUP": 0.7, "CAMLIV": 0.3}),
    ("Arriendos Carpintero", "13", "RENT", {"SUV": 0.5, "SEDAN": 0.3, "HATCH": 0.2}),
    ("Rent a Car Concón", "13", "RENT", {"SUV": 0.4, "SEDAN": 0.3, "HATCH": 0.3}),
    ("Logística Nuco", "13", "LOGI", {"CAMLIV": 0.7, "PICKUP": 0.3}),
    ("Sanitaria Lechuza", "13", "UTIL", {"PICKUP": 0.6, "HATCH": 0.4}),
    ("Eléctrica Aguilucho", "05", "UTIL", {"PICKUP": 0.7, "CAMLIV": 0.3}),
    ("Forestal Chuncho Austral", "08", "FORE", {"PICKUP": 0.8, "CAMLIV": 0.2}),
    ("Constructora Cernícalo", "08", "CONS", {"PICKUP": 0.6, "CAMLIV": 0.4}),
    ("Agrícola Tijeral", "07", "AGRI", {"PICKUP": 0.9, "CAMLIV": 0.1}),
    ("Frutícola Comesebo", "06", "AGRI", {"PICKUP": 0.8, "CAMLIV": 0.2}),
    ("Distribuidora Gaviotín", "13", "LOGI", {"CAMLIV": 0.6, "HATCH": 0.4}),
    ("Salmonera Chorlo", "10", "AQUA", {"PICKUP": 0.7, "CAMLIV": 0.3}),
    ("Seguridad Halcón", "13", "SERV", {"SUV": 0.4, "SEDAN": 0.6}),
    ("Telecomunicaciones Playero", "13", "SERV", {"HATCH": 0.5, "PICKUP": 0.5}),
    ("Constructora Huairavo", "04", "CONS", {"PICKUP": 0.7, "CAMLIV": 0.3}),
    ("Transportes Bandurrilla", "09", "LOGI", {"CAMLIV": 0.8, "PICKUP": 0.2}),
    ("Arriendos Concón Norte", "02", "RENT", {"PICKUP": 0.7, "SUV": 0.3}),
]
RISK_FLEET = "Servicios Mineros Canastero"
FORCED_BLOCK = {RISK_FLEET, "Arriendos Siete Colores", "Constructora Cernícalo", "Automotora Huala"}
LOCAL_VENDORS = [("2000101", "Transportes Chirigüe Carga", 0.07), ("2000102", "Agencia de Aduanas Rara", 0.04),
                 ("2000103", "Terminal Portuario Becacina", 0.03)]
FACTORY_VENDOR = {"ORV": "2000001", "TAR": "2000002", "MIR": "2000003"}
OVERSTOCK = {"ORV-GLA-01", "MIR-CIE-01"}
SALES_ORG = "CL10"


class Customer:
    def __init__(self, number, name, kind, region, weight=1.0, industry="", prefs=None):
        self.number, self.name, self.kind, self.region = number, name, kind, region
        self.weight, self.industry, self.prefs = weight, industry, prefs or {}
        self.city = REG[region][4]
        self.plant = REG[region][5]
        self.channel = "10" if kind == "dealer" else "20"
        self.terms, self.days = ("Z030", 30) if kind == "dealer" else ("Z060", 60)
        self.brands = []


def make_customers(rng):
    dealers = []
    names = iter(AVES[:35])
    n = 101
    for code, _name, _r, _w, _c, _p in REGIONES:
        count = DEALERS_PER_REGION[code]
        weights = [rng.uniform(0.6, 1.4) for _ in range(count)]
        s = sum(weights)
        for i in range(count):
            nm = next(names)
            dealers.append(Customer(f"1000{n:03d}", f"Automotora {nm}", "dealer", code, weights[i] / s, "AUTO"))
            n += 1
    patterns = {1: [["ORV", "TAR", "MIR"]], 2: [["ORV", "TAR"], ["MIR", "TAR"]], 3: [["ORV", "MIR"], ["TAR", "ORV"], ["MIR", "TAR"]],
                10: [["ORV"], ["TAR"], ["MIR"], ["ORV", "TAR"], ["MIR", "ORV"], ["TAR"], ["ORV"], ["MIR", "TAR"], ["ORV", "MIR", "TAR"], ["MIR"]]}
    for code in DEALERS_PER_REGION:
        group = [d for d in dealers if d.region == code]
        for d, brands in zip(group, patterns[len(group)]):
            d.brands = brands
    # Tiuque sells in Valparaíso.
    tiuque = next(d for d in dealers if d.name == SLOW_DEALER)
    other = next(d for d in dealers if d.region == "05")
    tiuque.region, other.region = other.region, tiuque.region
    tiuque.weight, other.weight = other.weight, tiuque.weight
    tiuque.brands, other.brands = other.brands, tiuque.brands
    for d in (tiuque, other):
        d.city, d.plant = REG[d.region][4], REG[d.region][5]
    fleets = [Customer(f"1000{201 + i:03d}", nm, "fleet", reg, 1.0, ind, prefs) for i, (nm, reg, ind, prefs) in enumerate(FLOTAS)]
    return dealers, fleets


def fleet_candidates(fleets, code, seg, y):
    def w(f):
        base = f.prefs.get(seg, 0)
        if f.name == RISK_FLEET and y == 2026 and seg == "PICKUP":
            base *= 3
        return base
    for group in ([f for f in fleets if f.region == code], [f for f in fleets if f.region == "13"], fleets):
        cands = {f.number: w(f) for f in group if w(f) > 0}
        if cands:
            return cands
    return {}


def build_orders(rng, ours_expected, dealers, fleets):
    bynum = {c.number: c for c in dealers + fleets}
    brand_weight = defaultdict(float)
    for d in dealers:
        for b in d.brands:
            brand_weight[(d.region, b)] += d.weight
    orders = []
    for y, m in MONTHS:
        scale = month_days(y, m) / calendar.monthrange(y, m)[1]
        exp = ours_expected[(y, m)]
        for d in dealers:
            lines = []
            for mat in MATERIALS:
                if mat.brand not in d.brands:
                    continue
                share = d.weight / brand_weight[(d.region, mat.brand)]
                q = poisson(rng, exp.get((d.region, mat.code), 0) * share * (1 - FLEET_SHARE[mat.seg]) * scale)
                while q > 12:
                    take = rng.randint(4, 10)
                    lines.append((mat, take))
                    q -= take
                if q:
                    lines.append((mat, q))
            rng.shuffle(lines)
            while lines:
                k = rng.choice((2, 2, 3, 3, 4))
                chosen, rest = [], []
                for ln in lines:
                    if len(chosen) < k and all(c[0] is not ln[0] for c in chosen):
                        chosen.append(ln)
                    else:
                        rest.append(ln)
                lines = rest
                orders.append({"cust": d, "created": rand_day(rng, y, m), "lines": chosen})
        per_fleet = defaultdict(lambda: defaultdict(int))
        for (code, matcode), e in sorted(exp.items()):
            mat = MAT[matcode]
            q = poisson(rng, e * FLEET_SHARE[mat.seg] * scale)
            if not q:
                continue
            cands = fleet_candidates(fleets, code, mat.seg, y)
            if cands:
                per_fleet[pick(rng, cands)][matcode] += q
        for fnum in sorted(per_fleet):
            lines = [(MAT[mc], q) for mc, q in sorted(per_fleet[fnum].items())]
            rng.shuffle(lines)
            while lines:
                k = rng.choice((1, 1, 2))
                chosen, lines = lines[:k], lines[k:]
                orders.append({"cust": bynum[fnum], "created": rand_day(rng, y, m), "lines": chosen})
    orders.sort(key=lambda o: (o["created"], o["cust"].number))
    for i, o in enumerate(orders):
        c = o["cust"]
        o["number"] = str(2100001 + i)
        lead = rng.randint(7, 21) if c.kind == "dealer" else rng.randint(14, 35)
        o["requested"] = o["created"] + timedelta(days=lead)
        o["plant"] = c.plant
        items = []
        for j, (mat, q) in enumerate(o["lines"]):
            price = mat.dealer_price if c.kind == "dealer" else round(mat.list_price * rng.uniform(0.84, 0.90), -3)
            items.append({"item": str(10 * (j + 1)), "mat": mat, "qty": q, "price": price, "net": price * q})
        o["items"] = items
        o["net"] = sum(it["net"] for it in items)
    return orders


def credit_status(rng, o):
    c, created = o["cust"], o["created"]
    if c.name in FORCED_BLOCK and date(2026, 12, 1) <= created <= CUTOFF - timedelta(days=2) and rng.random() < 0.75:
        return "B", None
    p = 0.03 if c.kind == "dealer" else (0.10 if created.year == 2025 else 0.15)
    risk = c.name == RISK_FLEET and created >= date(2026, 6, 1)
    if risk:
        p = 0.85
    if rng.random() < p:
        days = rng.randint(5, 14) if risk else rng.randint(1, 5)
        if created + timedelta(days=days) > CUTOFF:
            return "B", None
        return "D", days
    return "A", 0


def build_deliveries(rng, orders):
    """Deliveries with their goods issue; partial and late ones planted in plant 1200, Q4 2026."""
    deliveries = []
    for o in orders:
        o["credit"], o["block_days"] = credit_status(rng, o)
        o["deliveries"] = []
        if o["credit"] == "B":
            continue
        q4 = o["plant"] == "1200" and o["requested"] >= date(2026, 10, 1)
        p_late = 0.34 if q4 else (0.06 if o["created"].year == 2025 else 0.07)
        p_partial = 0.16 if q4 else 0.035
        dcreate = o["created"] + timedelta(days=o["block_days"] + rng.randint(1, 2))
        planned = max(dcreate + timedelta(days=1), o["requested"] - timedelta(days=rng.randint(0, 3)))
        gi = planned
        if rng.random() < p_late:
            gi = max(planned, o["requested"]) + timedelta(days=rng.randint(2, 14))
        first = [(it, it["qty"]) for it in o["items"]]
        second = []
        big = [it for it in o["items"] if it["qty"] >= 2]
        if big and rng.random() < p_partial:
            it = rng.choice(big)
            part = max(1, int(it["qty"] * rng.uniform(0.4, 0.75)))
            first = [(x, part if x is it else x["qty"]) for x in o["items"]]
            second = [(it, it["qty"] - part)]
        plan = [(dcreate, planned, gi, first)]
        if second:
            d2 = gi + timedelta(days=rng.randint(3, 10))
            plan.append((d2, d2 + timedelta(days=1), d2 + timedelta(days=rng.randint(1, 6)), second))
        for created, planned_gi, actual, lines in plan:
            if created > CUTOFF:
                continue
            dl = {"order": o, "created": created, "planned": planned_gi, "gi": actual if actual <= CUTOFF else None,
                  "lines": lines}
            o["deliveries"].append(dl)
            deliveries.append(dl)
    deliveries.sort(key=lambda d: (d["created"], d["order"]["number"]))
    for i, dl in enumerate(deliveries):
        dl["number"] = str(80000001 + i)
        dl["items"] = [{"item": str(10 * (j + 1)), "oitem": it, "qty": q} for j, (it, q) in enumerate(dl["lines"])]
    return deliveries


def otif_by_order(o):
    """True when every item reached its quantity with goods issues on or before the requested date."""
    for it in o["items"]:
        on_time = sum(di["qty"] for dl in o["deliveries"] if dl["gi"] and dl["gi"] <= o["requested"]
                      for di in dl["items"] if di["oitem"] is it)
        if on_time < it["qty"]:
            return False
    return True


def pay_delay(rng, cust, billed):
    t = mindex(billed.year, billed.month)
    if cust.name == RISK_FLEET:
        if billed >= date(2026, 4, 1):
            return None
        return max(-3, round(rng.gauss(9, 5)))
    if cust.kind == "dealer":
        mean = 3.0 + max(0, t - 12) * 0.55
        return max(-6, round(rng.gauss(mean, 3)))
    mean = 3 + max(0, t - 12) * 1.0
    return max(-8, round(rng.gauss(mean, 6)))


def build_billing(rng, deliveries):
    bills = []
    for dl in deliveries:
        if dl["gi"]:
            bills.append(dl)
    bills.sort(key=lambda d: (d["gi"], d["number"]))
    ar = []
    for i, dl in enumerate(bills):
        o, c = dl["order"], dl["order"]["cust"]
        dl["bill"] = str(90000001 + i)
        dl["acc"] = str(9000000001 + i)
        dl["bill_items"] = []
        net = tax = cost = 0
        for di in dl["items"]:
            it = di["oitem"]
            n = it["price"] * di["qty"]
            t = round(n * IVA)
            k = it["mat"].cost * di["qty"]
            dl["bill_items"].append({"item": di["item"], "di": di, "net": n, "tax": t, "cost": k})
            net, tax, cost = net + n, tax + t, cost + k
        dl["net"], dl["tax"], dl["gross"], dl["cost"] = net, tax, net + tax, cost
        due = dl["gi"] + timedelta(days=c.days)
        delay = pay_delay(rng, c, dl["gi"])
        paid = due + timedelta(days=delay) if delay is not None else None
        if paid and paid < dl["gi"]:
            paid = dl["gi"]
        if paid and paid > CUTOFF:
            paid = None
        ar.append({"dl": dl, "cust": c, "posted": dl["gi"], "due": due, "paid": paid, "amount": dl["gross"]})
    pays = sorted([a for a in ar if a["paid"]], key=lambda a: (a["paid"], a["dl"]["bill"]))
    for i, a in enumerate(pays):
        a["pay_doc"] = str(1400000001 + i)
    return bills, ar


def arrival_dates():
    out = []
    for y, m in [(2024, 11), (2024, 12)] + MONTHS:
        for day in (6, 21):
            d = date(y, m, day)
            if d <= CUTOFF:
                out.append(d)
    return out


def cover_days(d, plant, mat):
    if plant == "1200" and mat.seg == "PICKUP" and d >= date(2026, 9, 15):
        return 18
    if d.year < 2026:
        return 55
    return 55 + 30 * (d.month - 1) / 11


def build_inventory(rng, deliveries):
    """Receipts by lot and FIFO goods issues per plant and material."""
    issues = defaultdict(list)
    for dl in deliveries:
        if not dl["gi"]:
            continue
        for di in dl["items"]:
            issues[(dl["order"]["plant"], di["oitem"]["mat"].code)].append((dl["gi"], di["qty"], dl, di))
    arrivals = arrival_dates()
    receipts = []  # (date, plant, mat, qty, batch, emergency)
    consumed = []  # (dl, di, batch, qty, mat)
    lots_left = {}
    seq = defaultdict(int)

    def new_batch(d):
        seq[d] += 1
        return f"{d:%y%m%d}{seq[d]:04d}"

    for key in sorted(issues):
        plant, mc = key
        mat = MAT[mc]
        evs = sorted(issues[key], key=lambda e: (e[0], e[2]["number"], e[3]["item"]))
        dates = [e[0] for e in evs]
        qtys = [e[1] for e in evs]

        recent = sum(q for d, q in zip(dates, qtys) if CUTOFF - timedelta(days=60) < d <= CUTOFF) / 60

        def demand(a, b):
            known = sum(q for d, q in zip(dates, qtys) if a < d <= b)
            beyond = max(0, (b - max(a, CUTOFF)).days)
            return known + recent * beyond

        lots = deque()
        on_hand = 0
        ai = 0
        for gi, q, dl, di in evs + [(CUTOFF + timedelta(days=1), 0, None, None)]:
            while ai < len(arrivals) and arrivals[ai] <= gi:
                t = arrivals[ai]
                ai += 1
                if t > CUTOFF:
                    break
                cover = cover_days(t, plant, mat)
                if mc in OVERSTOCK and date(2026, 3, 1) <= t <= date(2026, 7, 31):
                    lastyear = t.replace(year=t.year - 1)
                    want = demand(lastyear, lastyear + timedelta(days=cover)) * 1.8
                elif mc in OVERSTOCK and t > date(2026, 7, 31):
                    want = 0
                else:
                    want = demand(t, t + timedelta(days=cover))
                r = int(round(want - on_hand))
                if r > 0:
                    b = new_batch(t)
                    receipts.append((t, plant, mc, r, b, False))
                    lots.append([b, t, r])
                    on_hand += r
            if dl is None:
                break
            if on_hand < q:
                short = q - on_hand + rng.randint(1, 4)
                t = gi - timedelta(days=2)
                b = new_batch(t)
                receipts.append((t, plant, mc, short, b, True))
                lots.append([b, t, short])
                on_hand += short
            need = q
            while need:
                lot = lots[0]
                take = min(need, lot[2])
                consumed.append((dl, di, lot[0], take, mat))
                lot[2] -= take
                need -= take
                on_hand -= take
                if lot[2] == 0:
                    lots.popleft()
        lots_left[key] = [l for l in lots if l[2] > 0]
    return receipts, consumed, lots_left


def sap_records(rng, dealers, fleets, orders, deliveries, bills, ar, receipts, consumed):
    sets = defaultdict(list)
    custs = dealers + fleets
    for c in custs:
        sets[("API_BUSINESS_PARTNER", "A_Customer")].append(esquemas.sap_row("API_BUSINESS_PARTNER", "A_Customer", {
            "Customer": c.number, "CustomerName": c.name, "CustomerFullName": c.name,
            "CustomerAccountGroup": "ZCON" if c.kind == "dealer" else "ZFLO",
            "CreationDate": iso(date(2015 + int(c.number[-2:]) % 9, 1 + int(c.number[-2:]) % 12, 10)),
            "Industry": c.industry}))
        sets[("API_BUSINESS_PARTNER", "A_CustomerSalesArea")].append(esquemas.sap_row("API_BUSINESS_PARTNER", "A_CustomerSalesArea", {
            "Customer": c.number, "SalesOrganization": SALES_ORG, "DistributionChannel": c.channel, "Division": "10",
            "CustomerGroup": "01" if c.kind == "dealer" else "02", "CustomerPaymentTerms": c.terms}))
        sets[("API_BUSINESS_PARTNER", "A_BusinessPartnerAddress")].append(esquemas.sap_row("API_BUSINESS_PARTNER", "A_BusinessPartnerAddress", {
            "BusinessPartner": c.number, "AddressID": str(30000 + int(c.number[-3:])), "Country": "CL",
            "Region": c.region, "CityName": c.city}))
    for mat in MATERIALS:
        sets[("API_PRODUCT_SRV", "A_Product")].append(esquemas.sap_row("API_PRODUCT_SRV", "A_Product", {
            "Product": mat.code, "ProductType": "HAWA", "ProductGroup": mat.seg, "BaseUnit": "UN", "Brand": mat.brand,
            "ProductHierarchy": f"{mat.brand}{mat.seg:<6}{mat.mcode}", "Division": "10", "CreationDate": "2024-06-03",
            "IsMarkedForDeletion": False, "IsBatchManagementRequired": True}))
        sets[("API_PRODUCT_SRV", "A_ProductDescription")].append(esquemas.sap_row("API_PRODUCT_SRV", "A_ProductDescription", {
            "Product": mat.code, "Language": "ES", "ProductDescription": mat.description}))
        for plant in PLANTS:
            sets[("API_PRODUCT_SRV", "A_ProductValuation")].append(esquemas.sap_row("API_PRODUCT_SRV", "A_ProductValuation", {
                "Product": mat.code, "ValuationArea": plant, "ValuationClass": "3100", "InventoryValuationProcedure": "V",
                "StandardPrice": mat.cost, "MovingAveragePrice": mat.cost, "PriceUnitQty": 1, "Currency": "CLP", "BaseUnit": "UN"}))
    for o in orders:
        c = o["cust"]
        delivered = {id(it): sum(di["qty"] for dl in o["deliveries"] if dl["gi"] for di in dl["items"] if di["oitem"] is it)
                     for it in o["items"]}
        st = []
        for it in o["items"]:
            dq = delivered[id(it)]
            it["status"] = "C" if dq >= it["qty"] else "B" if dq > 0 else "A"
            st.append(it["status"])
        overall = "C" if all(s == "C" for s in st) else "A" if all(s == "A" for s in st) else "B"
        last = max([o["created"]] + [dl["created"] for dl in o["deliveries"]] + [dl["gi"] for dl in o["deliveries"] if dl["gi"]])
        sets[("API_SALES_ORDER_SRV", "A_SalesOrder")].append(esquemas.sap_row("API_SALES_ORDER_SRV", "A_SalesOrder", {
            "SalesOrder": o["number"], "SalesOrderType": "OR", "SalesOrganization": SALES_ORG,
            "DistributionChannel": c.channel, "OrganizationDivision": "10", "SoldToParty": c.number,
            "CreationDate": iso(o["created"]), "SalesOrderDate": iso(o["created"]),
            "PurchaseOrderByCustomer": f"OC-{c.number[-3:]}-{o['number'][-5:]}", "TotalNetAmount": o["net"],
            "TransactionCurrency": "CLP", "RequestedDeliveryDate": iso(o["requested"]), "CustomerPaymentTerms": c.terms,
            "OverallSDProcessStatus": overall, "OverallTotalDeliveryStatus": overall,
            "TotalCreditCheckStatus": o["credit"], "LastChangeDate": iso(min(last, CUTOFF))}))
        for it in o["items"]:
            sets[("API_SALES_ORDER_SRV", "A_SalesOrderItem")].append(esquemas.sap_row("API_SALES_ORDER_SRV", "A_SalesOrderItem", {
                "SalesOrder": o["number"], "SalesOrderItem": it["item"], "SalesOrderItemCategory": "TAN",
                "SalesOrderItemText": it["mat"].description, "Material": it["mat"].code, "RequestedQuantity": it["qty"],
                "RequestedQuantityUnit": "UN", "NetAmount": it["net"], "TransactionCurrency": "CLP",
                "MaterialGroup": it["mat"].seg, "ProductionPlant": o["plant"], "SDProcessStatus": it["status"],
                "DeliveryStatus": it["status"]}))
    for dl in deliveries:
        o, c = dl["order"], dl["order"]["cust"]
        posted = "C" if dl["gi"] else "A"
        sets[("API_OUTBOUND_DELIVERY_SRV;v=0002", "A_OutbDeliveryHeader")].append(esquemas.sap_row("API_OUTBOUND_DELIVERY_SRV;v=0002", "A_OutbDeliveryHeader", {
            "DeliveryDocument": dl["number"], "DeliveryDocumentType": "LF", "CreationDate": dt0(dl["created"]),
            "DeliveryDate": dt0(o["requested"]), "PlannedGoodsIssueDate": dt0(dl["planned"]),
            "ActualGoodsMovementDate": dt0(dl["gi"]), "ShippingPoint": o["plant"], "SoldToParty": c.number,
            "ShipToParty": c.number, "SalesOrganization": SALES_ORG, "OverallGoodsMovementStatus": posted,
            "OverallSDProcessStatus": posted}))
        for di in dl["items"]:
            sets[("API_OUTBOUND_DELIVERY_SRV;v=0002", "A_OutbDeliveryItem")].append(esquemas.sap_row("API_OUTBOUND_DELIVERY_SRV;v=0002", "A_OutbDeliveryItem", {
                "DeliveryDocument": dl["number"], "DeliveryDocumentItem": di["item"], "DeliveryDocumentItemCategory": "TAN",
                "Material": di["oitem"]["mat"].code, "Plant": o["plant"], "StorageLocation": "0001",
                "ActualDeliveryQuantity": di["qty"], "DeliveryQuantityUnit": "UN", "ReferenceSDDocument": o["number"],
                "ReferenceSDDocumentItem": di["oitem"]["item"], "GoodsMovementStatus": posted}))
    for dl in bills:
        o, c = dl["order"], dl["order"]["cust"]
        sets[("API_BILLING_DOCUMENT_SRV", "A_BillingDocument")].append(esquemas.sap_row("API_BILLING_DOCUMENT_SRV", "A_BillingDocument", {
            "BillingDocument": dl["bill"], "BillingDocumentType": "F2", "BillingDocumentDate": iso(dl["gi"]),
            "CreationDate": iso(dl["gi"]), "SalesOrganization": SALES_ORG, "DistributionChannel": c.channel,
            "SoldToParty": c.number, "PayerParty": c.number, "TotalNetAmount": dl["net"], "TaxAmount": dl["tax"],
            "TotalGrossAmount": dl["gross"], "TransactionCurrency": "CLP", "CustomerPaymentTerms": c.terms,
            "CompanyCode": SALES_ORG, "FiscalYear": str(dl["gi"].year), "AccountingDocument": dl["acc"],
            "BillingDocumentIsCancelled": False}))
        for bi in dl["bill_items"]:
            di = bi["di"]
            sets[("API_BILLING_DOCUMENT_SRV", "A_BillingDocumentItem")].append(esquemas.sap_row("API_BILLING_DOCUMENT_SRV", "A_BillingDocumentItem", {
                "BillingDocument": dl["bill"], "BillingDocumentItem": bi["item"], "Material": di["oitem"]["mat"].code,
                "BillingQuantity": di["qty"], "BillingQuantityUnit": "UN", "NetAmount": bi["net"], "TaxAmount": bi["tax"],
                "CostAmount": bi["cost"], "TransactionCurrency": "CLP", "Plant": o["plant"],
                "MaterialGroup": di["oitem"]["mat"].seg, "SalesDocument": o["number"], "SalesDocumentItem": di["oitem"]["item"],
                "ReferenceSDDocument": dl["number"], "ReferenceSDDocumentItem": di["item"]}))
    return sets


def sap_finance_and_stock(rng, sets, ar, receipts, consumed):
    """Receivable and payable items of the accounting cube, and the material documents."""
    cube = sets[("API_OPLACCTGDOCITEMCUBE_SRV", "A_OperationalAcctgDocItemCube")]
    mdh = sets[("API_MATERIAL_DOCUMENT_SRV", "A_MaterialDocumentHeader")]
    mdi = sets[("API_MATERIAL_DOCUMENT_SRV", "A_MaterialDocumentItem")]

    def item(**v):
        v.setdefault("CompanyCode", SALES_ORG)
        v.setdefault("CompanyCodeCurrency", "CLP")
        cube.append(esquemas.sap_row("API_OPLACCTGDOCITEMCUBE_SRV", "A_OperationalAcctgDocItemCube", v))

    for a in sorted(ar, key=lambda a: a["dl"]["acc"]):
        dl, c, paid = a["dl"], a["cust"], a["paid"]
        common = {"Customer": c.number, "FinancialAccountType": "D", "AssignmentReference": dl["order"]["number"],
                  "DocumentReferenceID": dl["bill"], "BillingDocument": dl["bill"], "SalesDocument": dl["order"]["number"]}
        item(FiscalYear=str(a["posted"].year), AccountingDocument=dl["acc"], AccountingDocumentItem="1",
             AccountingDocumentType="RV", PostingDate=iso(a["posted"]), DocumentDate=iso(a["posted"]), NetDueDate=iso(a["due"]),
             ClearingDate=iso(paid), ClearingAccountingDocument=a.get("pay_doc", ""), IsCleared=bool(paid),
             AmountInCompanyCodeCurrency=a["amount"], DebitCreditCode="S", PaymentTerms=c.terms,
             OriginalReferenceDocument=dl["bill"], ReferenceDocumentType="VBRK", **common)
        if paid:
            item(FiscalYear=str(paid.year), AccountingDocument=a["pay_doc"], AccountingDocumentItem="1",
                 AccountingDocumentType="DZ", PostingDate=iso(paid), DocumentDate=iso(paid), NetDueDate=iso(paid),
                 ClearingDate=iso(paid), ClearingAccountingDocument=a["pay_doc"], IsCleared=True,
                 AmountInCompanyCodeCurrency=-a["amount"], DebitCreditCode="H",
                 OriginalReferenceDocument=f"{a['pay_doc']}{SALES_ORG}{paid.year}", ReferenceDocumentType="BKPF", **common)

    pur = sap_purchasing(rng, sets, receipts, consumed)
    ap = pur["ap"]
    for i, a in enumerate(sorted([a for a in ap if a["paid"]], key=lambda a: (a["paid"], a["doc"]))):
        a["pay_doc"] = str(1500000001 + i)
    for a in sorted(ap, key=lambda a: a["doc"]):
        common = {"Supplier": a["vendor"], "FinancialAccountType": "K", "AssignmentReference": a["po"], "DocumentReferenceID": a["ext"]}
        item(FiscalYear=str(a["posted"].year), AccountingDocument=a["doc"], AccountingDocumentItem="1", AccountingDocumentType="RE",
             PostingDate=iso(a["posted"]), DocumentDate=iso(a["doc_date"]), NetDueDate=iso(a["due"]), ClearingDate=iso(a["paid"]),
             ClearingAccountingDocument=a.get("pay_doc", ""), IsCleared=bool(a["paid"]), AmountInCompanyCodeCurrency=-a["amount"],
             DebitCreditCode="H", PaymentTerms=a["terms"], OriginalReferenceDocument=a["inv"] + a["fy"], ReferenceDocumentType="RMRP",
             **common)
        if a["paid"]:
            item(FiscalYear=str(a["paid"].year), AccountingDocument=a["pay_doc"], AccountingDocumentItem="1", AccountingDocumentType="KZ",
                 PostingDate=iso(a["paid"]), DocumentDate=iso(a["paid"]), NetDueDate=iso(a["paid"]), ClearingDate=iso(a["paid"]),
                 ClearingAccountingDocument=a["pay_doc"], IsCleared=True, AmountInCompanyCodeCurrency=a["amount"], DebitCreditCode="S",
                 OriginalReferenceDocument=f"{a['pay_doc']}{SALES_ORG}{a['paid'].year}", ReferenceDocumentType="BKPF", **common)

    by_dl = defaultdict(list)
    for dl, di, batch, q, mat in consumed:
        by_dl[dl["number"]].append((dl, di, batch, q, mat))
    order = sorted(by_dl, key=lambda n: (by_dl[n][0][0]["gi"], n))
    for n, num in enumerate(order):
        dl = by_dl[num][0][0]
        o = dl["order"]
        md = str(4900000001 + n)
        mdh.append(esquemas.sap_row("API_MATERIAL_DOCUMENT_SRV", "A_MaterialDocumentHeader", {
            "MaterialDocumentYear": str(dl["gi"].year), "MaterialDocument": md, "InventoryTransactionType": "WL",
            "ReferenceDocument": num, "PostingDate": iso(dl["gi"]), "DocumentDate": iso(dl["gi"]), "CreationDate": iso(dl["gi"])}))
        for i, (_dl, di, batch, q, mat) in enumerate(sorted(by_dl[num], key=lambda x: (x[1]["item"], x[2]))):
            mdi.append(esquemas.sap_row("API_MATERIAL_DOCUMENT_SRV", "A_MaterialDocumentItem", {
                "MaterialDocumentYear": str(dl["gi"].year), "MaterialDocument": md, "MaterialDocumentItem": str(i + 1),
                "Material": mat.code, "Plant": o["plant"], "StorageLocation": "0001", "Batch": batch, "GoodsMovementType": "601",
                "DebitCreditCode": "H", "QuantityInBaseUnit": q, "MaterialBaseUnit": "UN", "CompanyCodeCurrency": "CLP",
                "Delivery": num, "DeliveryItem": di["item"], "SalesOrder": o["number"], "SalesOrderItem": di["oitem"]["item"],
                "Customer": o["cust"].number}))
    return pur


# ---------------------------------------------------------------- SAP purchasing (Velmora)

PURCH_ORG = SALES_ORG
FACTORY_COUNTRY = {"ORV": "CN", "TAR": "IN", "MIR": "CN"}
SERVICE_TEXT = {"2000101": "Transporte", "2000102": "Servicio de aduana", "2000103": "Servicio portuario"}
SERVICE_GROUP = {"2000101": "S01", "2000102": "S02", "2000103": "S03"}
# number, name, account group, net payment days, lead time in days
PARTS_SUPPLIERS = [
    ("2000201", "Distribuidora Repuestos Lenga", "ZNAC", 30, (5, 9)),
    ("2000202", "Lubricantes Tepa", "ZNAC", 30, (4, 7)),
    ("2000203", "Seguridad Vial Coigüe", "ZNAC", 45, (6, 10)),
    ("2000204", "Neumáticos Raulí", "ZNAC", 60, (5, 9)),
    ("2000205", "Baterías Luma", "ZNAC", 30, (4, 8)),
    ("2000206", "Accesorios Maitén", "ZNAC", 30, (6, 10)),
    ("2000207", "Importadora Ulmo Partes", "ZIMP", 60, (25, 35)),
    ("2000208", "Frenos Mañío", "ZNAC", 30, (5, 9)),
    ("2000209", "Láminas y Alarmas Notro", "ZNAC", 30, (5, 9)),
    ("2000210", "Filtros Avellano", "ZNAC", 45, (5, 9)),
    ("2000211", "Iluminación Tineo", "ZNAC", 30, (4, 8)),
    ("2000212", "Insumos de Taller Belloto", "ZNAC", 30, (3, 6)),
]
PRICE_RAISER = "2000201"
LATE_SUPPLIER = "2000002"
PO_AFTER_INVOICE = {"2000102": 0.70, "2000101": 0.25, "2000103": 0.05, "2000211": 0.10, "2000212": 0.10}
# code, description, material group, net unit price CLP, supplier, uses per vehicle delivered (segment, diesel, gas, MT or *)
PARTS = [
    ("R-1001", "Extintor PQS 1 kg", "R01", 14_900, "2000203", {"*": 1.0}),
    ("R-1002", "Botiquín vehicular", "R01", 8_500, "2000203", {"*": 1.0}),
    ("R-1003", "Triángulo reflectante (par)", "R01", 7_900, "2000203", {"*": 1.0}),
    ("R-1004", "Chaleco reflectante", "R01", 2_900, "2000203", {"*": 1.0}),
    ("R-1005", "Kit de herramientas y gata", "R01", 24_000, "2000201", {"*": 1.0}),
    ("R-2001", "Juego de pisos de goma", "R02", 19_900, "2000206", {"*": 1.0}),
    ("R-2002", "Lámina de seguridad (juego)", "R02", 89_000, "2000209", {"*": 0.25}),
    ("R-2003", "Alarma con inmovilizador", "R02", 129_000, "2000209", {"*": 0.12}),
    ("R-2004", "Barra antivuelco", "R02", 249_000, "2000201", {"PICKUP": 0.55}),
    ("R-2005", "Cubre pick-up de lona", "R02", 189_000, "2000201", {"PICKUP": 0.45}),
    ("R-2006", "Tiro de arrastre", "R02", 159_000, "2000201", {"PICKUP": 0.30, "CAMLIV": 0.50}),
    ("R-2007", "Protector de cárter", "R02", 79_000, "2000201", {"PICKUP": 0.25}),
    ("R-2008", "Cámara de retroceso", "R02", 69_000, "2000209", {"*": 0.08}),
    ("R-3001", "Aceite motor 5W-30 bidón 4 L", "R03", 32_000, "2000202", {"gas": 0.4}),
    ("R-3002", "Aceite motor 15W-40 bidón 4 L", "R03", 29_000, "2000202", {"diesel": 0.4}),
    ("R-3003", "Refrigerante bidón 4 L", "R03", 12_500, "2000202", {"*": 0.2}),
    ("R-3004", "Líquido de frenos DOT 4 500 ml", "R03", 6_900, "2000202", {"*": 0.2}),
    ("R-3005", "Limpiaparabrisas concentrado 1 L", "R03", 2_900, "2000202", {"*": 1.0}),
    ("R-4001", "Batería 12 V 60 Ah", "R04", 89_000, "2000205", {"gas": 0.03}),
    ("R-4002", "Batería 12 V 90 Ah", "R04", 129_000, "2000205", {"diesel": 0.03}),
    ("R-4003", "Neumático 205/55 R16", "R04", 79_000, "2000204", {"SEDAN": 0.02, "HATCH": 0.02}),
    ("R-4004", "Neumático 225/65 R17", "R04", 99_000, "2000204", {"SUV": 0.02}),
    ("R-4005", "Neumático 265/65 R17 AT", "R04", 139_000, "2000204", {"PICKUP": 0.03}),
    ("R-4006", "Pastillas de freno delanteras", "R04", 39_000, "2000208", {"*": 0.04}),
    ("R-4007", "Disco de freno delantero", "R04", 59_000, "2000208", {"*": 0.015}),
    ("R-4008", "Kit de embrague", "R04", 289_000, "2000208", {"MT": 0.005}),
    ("R-4009", "Filtro de aceite", "R04", 6_900, "2000210", {"*": 0.08}),
    ("R-4010", "Filtro de aire", "R04", 12_900, "2000210", {"*": 0.05}),
    ("R-4011", "Filtro de combustible diésel", "R04", 18_900, "2000210", {"diesel": 0.04}),
    ("R-4012", "Filtro de cabina", "R04", 9_900, "2000210", {"*": 0.04}),
    ("R-4013", "Plumillas (par)", "R04", 14_900, "2000211", {"*": 0.06}),
    ("R-4014", "Ampolleta H4", "R04", 5_900, "2000211", {"*": 0.03}),
    ("R-4015", "Ampolleta LED de posición", "R04", 3_900, "2000211", {"*": 0.03}),
    ("R-4016", "Amortiguador delantero", "R04", 119_000, "2000207", {"*": 0.01}),
    ("R-4017", "Sensor ABS", "R04", 89_000, "2000207", {"*": 0.005}),
    ("R-4018", "Módulo de control de luces", "R04", 249_000, "2000207", {"*": 0.003}),
    ("R-4019", "Correa de accesorios", "R04", 29_000, "2000201", {"*": 0.01}),
    ("R-4020", "Bujía de iridio", "R04", 9_900, "2000201", {"gas": 0.04}),
    ("R-5001", "Paño de microfibra (paquete 10)", "R05", 9_900, "2000212", {"*": 0.2}),
    ("R-5002", "Cera protectora 1 L", "R05", 14_900, "2000212", {"*": 0.1}),
    ("R-5003", "Film protector de pintura (rollo)", "R05", 49_000, "2000212", {"*": 0.05}),
    ("R-5004", "Cubreasientos desechable (caja 100)", "R05", 39_000, "2000212", {"*": 0.01}),
]
PART = {p[0]: p for p in PARTS}


def part_rate(rates, mat):
    diesel = "Diésel" in mat.version
    if mat.seg in rates:
        return rates[mat.seg]
    if diesel and "diesel" in rates:
        return rates["diesel"]
    if not diesel and "gas" in rates:
        return rates["gas"]
    if "MT" in rates and "MT" in mat.version.split():
        return rates["MT"]
    return rates.get("*", 0.0)


def delivery_delay(rng, vendor, plant, gr):
    if vendor == LATE_SUPPLIER and gr >= date(2026, 7, 1):
        return rng.randint(15, 35) if plant == "1200" else rng.randint(6, 25)
    if vendor == "2000207":
        return 0 if rng.random() < 0.7 else rng.randint(3, 12)
    return 0 if rng.random() < 0.85 else rng.randint(1, 4)


def vehicle_pos(rng, receipts):
    groups = defaultdict(list)
    for r in receipts:
        groups[(r[0], r[1], MAT[r[2]].brand, r[5])].append(r)
    pos = []
    for (t, plant, brand, emergency), rs in sorted(groups.items()):
        vendor = FACTORY_VENDOR[brand]
        if emergency:
            planned = t - timedelta(days=rng.randint(0, 2))
            created = t - timedelta(days=rng.randint(10, 20))
        else:
            planned = t - timedelta(days=delivery_delay(rng, vendor, plant, t))
            created = planned - timedelta(days=rng.randint(60, 80))
        days = 75 if t < date(2026, 4, 1) else 45
        items = [{"material": mc, "text": MAT[mc].description, "group": MAT[mc].seg, "qty": q, "price": round(MAT[mc].cost * 0.86),
                  "batch": batch, "sloc": "0001"} for _t, _p, mc, q, batch, _e in sorted(rs, key=lambda r: (r[2], r[4]))]
        pos.append({"kind": "vehicle", "vendor": vendor, "plant": plant, "created": created, "planned": planned, "gr": t,
                    "items": items, "pgroup": "V01", "user": "IMPORT01", "days": days, "terms": f"Z0{days}", "incoterms": "FOB",
                    "inv_date": t - timedelta(days=3 if emergency else 38), "inv_post": t, "base": t, "tax": "C0", "vat": 0.0,
                    "header": f"BL-{brand}-{t:%y%m%d}-{plant[-2:]}", "brand": brand})
    recent = defaultdict(float)
    for t, plant, mc, q, _b, emergency in receipts:
        if not emergency and t > CUTOFF - timedelta(days=90):
            recent[(plant, mc)] += q / 6
    for d in [date(2027, mm, day) for mm in (1, 2, 3) for day in (6, 21)]:
        for plant in PLANTS:
            for brand, vendor in FACTORY_VENDOR.items():
                created = d - timedelta(days=rng.randint(60, 80))
                items = [{"material": mat.code, "text": mat.description, "group": mat.seg, "price": round(mat.cost * 0.86),
                          "qty": max(1, round(recent[(plant, mat.code)] * rng.uniform(0.8, 1.2))), "batch": "", "sloc": "0001"}
                         for mat in MATERIALS if mat.brand == brand and recent[(plant, mat.code)] >= 0.5]
                if created > CUTOFF or not items:
                    continue
                days = 45
                pos.append({"kind": "vehicle", "vendor": vendor, "plant": plant, "created": created, "planned": d, "gr": None,
                            "items": items, "pgroup": "V01", "user": "IMPORT01", "days": days, "terms": f"Z0{days}", "incoterms": "FOB",
                            "inv_date": d - timedelta(days=38), "inv_post": d, "base": d, "tax": "C0", "vat": 0.0,
                            "header": f"BL-{brand}-{d:%y%m%d}-{plant[-2:]}", "brand": brand})
    return pos


def service_pos(rng, receipts):
    monthly = defaultdict(lambda: [0, 0.0])
    for t, plant, mc, q, _b, _e in receipts:
        k = monthly[(t.year, t.month, plant)]
        k[0] += q
        k[1] += q * MAT[mc].cost
    pos = []
    for (y, m, plant), (n, value) in sorted(monthly.items()):
        for num, _name, share in LOCAL_VENDORS:
            inv_date = month_end(y, m) - timedelta(days=rng.randint(0, 3))
            if rng.random() < PO_AFTER_INVOICE.get(num, 0):
                created = inv_date + timedelta(days=rng.randint(2, 20))
            else:
                created = date(y, m, 1) + timedelta(days=rng.randint(0, 4))
            if created > CUTOFF:
                continue
            post = max(inv_date + timedelta(days=rng.randint(1, 3)), created + timedelta(days=rng.randint(0, 2)))
            pos.append({"kind": "service", "vendor": num, "plant": plant, "created": created, "planned": month_end(y, m), "gr": None,
                        "items": [{"material": "", "text": f"{SERVICE_TEXT[num]} {y}-{m:02d} planta {plant}", "group": SERVICE_GROUP[num],
                                   "qty": n, "price": round(value * share / n), "batch": "", "sloc": ""}],
                        "pgroup": "S01", "user": "COMPRAS01", "days": 30, "terms": "Z030", "incoterms": "",
                        "inv_date": inv_date, "inv_post": post, "base": inv_date, "tax": "C1", "vat": IVA,
                        "header": f"Servicio {y}-{m:02d}"})
    return pos


def parts_pos(rng, consumed):
    usage = defaultdict(float)
    for dl, _di, _batch, q, mat in consumed:
        d, plant = dl["gi"], dl["order"]["plant"]
        for code, _desc, _g, _p, _s, rates in PARTS:
            r = part_rate(rates, mat)
            if r:
                usage[(plant, d.year, d.month, code)] += q * r
    by_supplier = defaultdict(list)
    for p in PARTS:
        by_supplier[p[4]].append(p)
    price = {(p[0], plant): float(p[3]) for p in PARTS for plant in PLANTS}
    on_hand, pending = defaultdict(int), defaultdict(list)
    pos, consumption = [], []
    for y, m in [(2024, 12)] + MONTHS:
        if (y, m) == (2026, 1):
            for k in price:
                price[k] *= 1.03
        nxt = (2025, 1) if (y, m) == (2024, 12) else (y, m)
        for plant in PLANTS:
            for num, _name, _ag, days, (lo, hi) in PARTS_SUPPLIERS:
                created = date(y, m, 2 + int(num[-2:]) % 6)
                if created > CUTOFF:
                    continue
                items = []
                for code, desc, mg, _p, _s, _r in by_supplier[num]:
                    key = (code, plant)
                    exp = usage[(plant, nxt[0], nxt[1], code)]
                    if exp <= 0:
                        continue
                    position = on_hand[key] + sum(q for _d, q in pending[key])
                    qty = math.ceil(exp * rng.uniform(1.15, 1.40) - position)
                    if qty <= 0:
                        continue
                    if num == PRICE_RAISER and created >= date(2026, 7, 1) and rng.random() < 0.4:
                        price[key] *= rng.uniform(1.08, 1.22)
                    items.append({"material": code, "text": desc, "group": mg, "qty": qty, "batch": "", "sloc": "0002",
                                  "price": round(price[key] * rng.uniform(0.992, 1.008))})
                if not items:
                    continue
                planned = created + timedelta(days=rng.randint(lo, hi))
                gr = planned + timedelta(days=delivery_delay(rng, num, plant, planned))
                for it in items:
                    pending[(it["material"], plant)].append((gr, it["qty"]))
                if rng.random() < PO_AFTER_INVOICE.get(num, 0.0):
                    inv_date = created - timedelta(days=rng.randint(2, 10))
                else:
                    inv_date = gr + timedelta(days=rng.randint(0, 3))
                local = num != "2000207"
                pos.append({"kind": "part", "vendor": num, "plant": plant, "created": created, "planned": planned,
                            "gr": gr if gr <= CUTOFF else None, "items": items, "pgroup": "R01", "user": "COMPRAS02", "days": days,
                            "terms": f"Z0{days}", "incoterms": "DAP" if local else "CIF", "inv_date": inv_date,
                            "inv_post": max(inv_date, gr) + timedelta(days=rng.randint(1, 5)), "base": inv_date,
                            "tax": "C1" if local else "C0", "vat": IVA if local else 0.0, "header": ""})
        me = min(month_end(y, m), CUTOFF)
        for key in list(pending):
            keep = []
            for d, q in pending[key]:
                if d <= me:
                    on_hand[key] += q
                else:
                    keep.append((d, q))
            pending[key] = keep
        if (y, m) == (2024, 12):
            continue
        for plant in PLANTS:
            for code, *_rest in PARTS:
                key = (code, plant)
                q = min(on_hand[key], poisson(rng, usage[(plant, y, m, code)]))
                if q > 0:
                    consumption.append((me, plant, code, q))
                    on_hand[key] -= q
    return pos, consumption, {k: round(v) for k, v in price.items()}, dict(on_hand)


def sap_purchasing(rng, sets, receipts, consumed):
    """Suppliers, purchase orders, goods receipts, parts consumption and supplier invoices."""
    R = esquemas.sap_row
    vehicles = vehicle_pos(rng, receipts)
    services = service_pos(rng, receipts)
    parts, consumption, part_price, part_stock = parts_pos(rng, consumed)
    pos = sorted(vehicles + services + parts, key=lambda p: (p["created"], p["kind"], p["vendor"], p["plant"]))
    for i, p in enumerate(pos):
        p["number"] = str(4500000001 + i)
        for j, it in enumerate(p["items"]):
            it["item"] = str(10 * (j + 1))

    suppliers = [(num, FABRICAS[b], "ZIMP", "V01", 45, FACTORY_COUNTRY[b], "", "") for b, num in FACTORY_VENDOR.items()]
    suppliers += [(num, name, "ZNAC", "S01", 30, "CL", "05" if num != "2000101" else "13", "San Antonio" if num != "2000101" else "Santiago")
                  for num, name, _s in LOCAL_VENDORS]
    suppliers += [(num, name, ag, "R01", days, "CL", "13", "Santiago") for num, name, ag, days, _l in PARTS_SUPPLIERS]
    for num, name, ag, pg, days, country, region, city in sorted(suppliers):
        sets[("API_BUSINESS_PARTNER", "A_Supplier")].append(R("API_BUSINESS_PARTNER", "A_Supplier", {
            "Supplier": num, "SupplierName": name, "SupplierAccountGroup": ag, "CreationDate": "2016-03-01" if num < "2000200" else "2019-08-05"}))
        sets[("API_BUSINESS_PARTNER", "A_SupplierPurchasingOrg")].append(R("API_BUSINESS_PARTNER", "A_SupplierPurchasingOrg", {
            "Supplier": num, "PurchasingOrganization": PURCH_ORG, "PurchasingGroup": pg, "PaymentTerms": f"Z0{days}",
            "PurchaseOrderCurrency": "CLP"}))
        sets[("API_BUSINESS_PARTNER", "A_BusinessPartnerAddress")].append(R("API_BUSINESS_PARTNER", "A_BusinessPartnerAddress", {
            "BusinessPartner": num, "AddressID": str(40000 + int(num[-3:])), "Country": country, "Region": region, "CityName": city}))
    for code, desc, mg, _p, _s, _r in PARTS:
        sets[("API_PRODUCT_SRV", "A_Product")].append(R("API_PRODUCT_SRV", "A_Product", {
            "Product": code, "ProductType": "ERSA", "ProductGroup": mg, "BaseUnit": "UN", "Division": "00", "CreationDate": "2024-06-03"}))
        sets[("API_PRODUCT_SRV", "A_ProductDescription")].append(R("API_PRODUCT_SRV", "A_ProductDescription", {
            "Product": code, "Language": "ES", "ProductDescription": desc}))
        for plant in PLANTS:
            sets[("API_PRODUCT_SRV", "A_ProductValuation")].append(R("API_PRODUCT_SRV", "A_ProductValuation", {
                "Product": code, "ValuationArea": plant, "ValuationClass": "3030", "InventoryValuationProcedure": "V",
                "StandardPrice": part_price[(code, plant)], "MovingAveragePrice": part_price[(code, plant)], "PriceUnitQty": 1,
                "Currency": "CLP", "BaseUnit": "UN"}))

    mdh = sets[("API_MATERIAL_DOCUMENT_SRV", "A_MaterialDocumentHeader")]
    mdi = sets[("API_MATERIAL_DOCUMENT_SRV", "A_MaterialDocumentItem")]
    with_gr = sorted([p for p in pos if p["gr"]], key=lambda p: (p["gr"], p["kind"] != "vehicle", p["number"]))
    for n, p in enumerate(with_gr):
        p["md"] = str(5000000001 + n)
        t = p["gr"]
        mdh.append(R("API_MATERIAL_DOCUMENT_SRV", "A_MaterialDocumentHeader", {
            "MaterialDocumentYear": str(t.year), "MaterialDocument": p["md"], "InventoryTransactionType": "WE", "GoodsMovementCode": "01",
            "ReferenceDocument": p["header"] if p["kind"] == "vehicle" else f"GD-{p['number'][-6:]}", "PostingDate": iso(t),
            "DocumentDate": iso(p["inv_date"] if p["kind"] == "vehicle" else t), "CreationDate": iso(t)}))
        for k, it in enumerate(p["items"]):
            it["md_item"] = str(k + 1)
            mdi.append(R("API_MATERIAL_DOCUMENT_SRV", "A_MaterialDocumentItem", {
                "MaterialDocumentYear": str(t.year), "MaterialDocument": p["md"], "MaterialDocumentItem": it["md_item"],
                "Material": it["material"], "Plant": p["plant"], "StorageLocation": it["sloc"], "Batch": it["batch"],
                "GoodsMovementType": "101", "DebitCreditCode": "S", "QuantityInBaseUnit": it["qty"], "MaterialBaseUnit": "UN",
                "CompanyCodeCurrency": "CLP", "PurchaseOrder": p["number"], "PurchaseOrderItem": it["item"], "Supplier": p["vendor"]}))
    by_doc = defaultdict(list)
    for me, plant, code, q in consumption:
        by_doc[(me, plant)].append((code, q))
    for n, (me, plant) in enumerate(sorted(by_doc)):
        md = str(4950000001 + n)
        mdh.append(R("API_MATERIAL_DOCUMENT_SRV", "A_MaterialDocumentHeader", {
            "MaterialDocumentYear": str(me.year), "MaterialDocument": md, "InventoryTransactionType": "WA", "GoodsMovementCode": "03",
            "ReferenceDocument": f"PDI-{plant}-{me:%Y%m}", "PostingDate": iso(me), "DocumentDate": iso(me), "CreationDate": iso(me)}))
        for k, (code, q) in enumerate(sorted(by_doc[(me, plant)])):
            mdi.append(R("API_MATERIAL_DOCUMENT_SRV", "A_MaterialDocumentItem", {
                "MaterialDocumentYear": str(me.year), "MaterialDocument": md, "MaterialDocumentItem": str(k + 1), "Material": code,
                "Plant": plant, "StorageLocation": "0002", "GoodsMovementType": "201", "DebitCreditCode": "H", "QuantityInBaseUnit": q,
                "MaterialBaseUnit": "UN", "CompanyCodeCurrency": "CLP", "CostCenter": f"PDI{plant}", "GLAccount": "6101100"}))

    invoiced = [p for p in pos if p["inv_post"] <= CUTOFF and (p["kind"] == "service" or p["gr"])]
    invoiced.sort(key=lambda p: (p["inv_post"], p["number"]))
    ext_seq = defaultdict(int)
    ap = []
    for i, p in enumerate(invoiced):
        p["inv"], p["fy"] = str(5105600001 + i), str(p["inv_post"].year)
        ext_seq[p["vendor"]] += 1
        if p["kind"] == "vehicle":
            p["ext"] = f"{p['brand']}-{p['inv_date']:%y}-{ext_seq[p['vendor']]:05d}"
        else:
            p["ext"] = str(100000 + 37 * int(p["vendor"][-3:]) + ext_seq[p["vendor"]])
        net = sum(it["qty"] * it["price"] for it in p["items"])
        gross = round(net * (1 + p["vat"]))
        p["net"], p["gross"] = net, gross
        sets[("API_SUPPLIERINVOICE_PROCESS_SRV", "A_SupplierInvoice")].append(R("API_SUPPLIERINVOICE_PROCESS_SRV", "A_SupplierInvoice", {
            "SupplierInvoice": p["inv"], "FiscalYear": p["fy"], "CompanyCode": SALES_ORG, "DocumentDate": iso(p["inv_date"]),
            "PostingDate": iso(p["inv_post"]), "InvoiceReceiptDate": iso(max(p["inv_date"], p["inv_post"] - timedelta(days=1))),
            "SupplierInvoiceIDByInvcgParty": p["ext"], "InvoicingParty": p["vendor"], "DocumentCurrency": "CLP", "InvoiceGrossAmount": gross,
            "PaymentTerms": p["terms"], "DueCalculationBaseDate": iso(p["base"]), "NetPaymentDays": p["days"], "AccountingDocumentType": "RE",
            "SupplierInvoiceStatus": "5", "DocumentHeaderText": p["header"] or f"OC {p['number']}"}))
        for k, it in enumerate(p["items"]):
            sets[("API_SUPPLIERINVOICE_PROCESS_SRV", "A_SuplrInvcItemPurOrdRef")].append(R("API_SUPPLIERINVOICE_PROCESS_SRV", "A_SuplrInvcItemPurOrdRef", {
                "SupplierInvoice": p["inv"], "FiscalYear": p["fy"], "SupplierInvoiceItem": str(k + 1), "PurchaseOrder": p["number"],
                "PurchaseOrderItem": it["item"], "Plant": p["plant"], "ReferenceDocument": p.get("md", ""),
                "ReferenceDocumentFiscalYear": str(p["gr"].year) if p["gr"] else "", "ReferenceDocumentItem": it.get("md_item", ""),
                "TaxCode": p["tax"], "DocumentCurrency": "CLP", "SupplierInvoiceItemAmount": it["qty"] * it["price"],
                "PurchaseOrderQuantityUnit": "UN", "QuantityInPurchaseOrderUnit": it["qty"], "SupplierInvoiceItemText": it["text"],
                "IsFinallyInvoiced": True}))
        due = p["base"] + timedelta(days=p["days"])
        paid = due + timedelta(days=rng.randint(-3, 2) if p["kind"] == "vehicle" else rng.randint(0, 6))
        ap.append({"vendor": p["vendor"], "posted": p["inv_post"], "doc_date": p["inv_date"], "due": due,
                   "paid": paid if paid <= CUTOFF else None, "amount": gross, "doc": str(5100000001 + i), "inv": p["inv"],
                   "fy": p["fy"], "po": p["number"], "ext": p["ext"], "terms": p["terms"], "factory": p["kind"] == "vehicle"})

    for p in pos:
        sets[("API_PURCHASEORDER_PROCESS_SRV", "A_PurchaseOrder")].append(R("API_PURCHASEORDER_PROCESS_SRV", "A_PurchaseOrder", {
            "PurchaseOrder": p["number"], "CompanyCode": SALES_ORG, "PurchaseOrderType": "NB",
            "PurchasingProcessingStatus": "05" if p["kind"] == "vehicle" else "02", "CreatedByUser": p["user"], "CreationDate": iso(p["created"]),
            "Supplier": p["vendor"], "PurchasingOrganization": PURCH_ORG, "PurchasingGroup": p["pgroup"], "PurchaseOrderDate": iso(p["created"]),
            "DocumentCurrency": "CLP", "PaymentTerms": p["terms"], "NetPaymentDays": p["days"], "IncotermsClassification": p["incoterms"]}))
        service = p["kind"] == "service"
        for it in p["items"]:
            sets[("API_PURCHASEORDER_PROCESS_SRV", "A_PurchaseOrderItem")].append(R("API_PURCHASEORDER_PROCESS_SRV", "A_PurchaseOrderItem", {
                "PurchaseOrder": p["number"], "PurchaseOrderItem": it["item"], "PurchaseOrderItemText": it["text"][:40],
                "Material": it["material"], "MaterialGroup": it["group"], "Plant": p["plant"], "StorageLocation": it["sloc"],
                "OrderQuantity": it["qty"], "PurchaseOrderQuantityUnit": "UN", "NetPriceAmount": it["price"], "NetPriceQuantity": 1,
                "DocumentCurrency": "CLP", "PurchaseOrderItemCategory": "0", "AccountAssignmentCategory": "K" if service else "",
                "ProductType": "2" if service else "1", "IsCompletelyDelivered": bool(p["gr"]) or (service and "inv" in p),
                "IsFinallyInvoiced": "inv" in p, "GoodsReceiptIsExpected": not service, "InvoiceIsExpected": True,
                "InvoiceIsGoodsReceiptBased": not service}))
            sets[("API_PURCHASEORDER_PROCESS_SRV", "A_PurchaseOrderScheduleLine")].append(R("API_PURCHASEORDER_PROCESS_SRV", "A_PurchaseOrderScheduleLine", {
                "PurchasingDocument": p["number"], "PurchasingDocumentItem": it["item"], "ScheduleLine": "1",
                "ScheduleLineDeliveryDate": iso(p["planned"]), "SchedLineStscDeliveryDate": iso(p["planned"]),
                "ScheduleLineOrderQuantity": it["qty"], "ScheduleLineCommittedQuantity": it["qty"], "PurchaseOrderQuantityUnit": "UN"}))
    return {"pos": pos, "ap": ap, "consumption": consumption, "part_price": part_price, "part_stock": part_stock}


def p2p_facts(pur):
    pos, ap = pur["pos"], pur["ap"]
    names = {num: FABRICAS[b] for b, num in FACTORY_VENDOR.items()}
    names.update({num: name for num, name, _s in LOCAL_VENDORS})
    names.update({num: name for num, name, *_r in PARTS_SUPPLIERS})
    invoiced = [p for p in pos if "inv" in p]
    spend = defaultdict(lambda: defaultdict(float))
    for p in invoiced:
        spend[p["vendor"]][p["inv_post"].year] += p["net"]
    total = sum(sum(v.values()) for v in spend.values())
    lines = [f"Purchase orders: {len(pos)} ({sum(p['kind'] == 'vehicle' for p in pos)} vehicles, {sum(p['kind'] == 'service' for p in pos)} services, "
             f"{sum(p['kind'] == 'part' for p in pos)} parts). Supplier invoices posted up to the cut-off: {len(invoiced)}. "
             f"Open purchase orders without goods receipt at the cut-off: {sum(1 for p in pos if p['kind'] != 'service' and not p['gr'])}.", "",
             "Spend by supplier: sum of `A_SuplrInvcItemPurOrdRef.SupplierInvoiceItemAmount` (net of IVA), by the year of the invoice `PostingDate`.", "",
             "| Supplier | Name | 2025 | 2026 | Share of all | Cumulative |", "| --- | --- | --- | --- | --- | --- |"]
    cum = 0.0
    for num, v in sorted(spend.items(), key=lambda kv: -sum(kv[1].values())):
        s = sum(v.values())
        cum += s
        lines.append(f"| {num} | {names[num]} | {clp(v.get(2025, 0))} | {clp(v.get(2026, 0))} | {pct(s / total)} | {pct(cum / total)} |")
    parts_spend = {num: sum(spend[num].values()) for num, *_r in PARTS_SUPPLIERS if num in spend}
    ps = sum(parts_spend.values())
    lines += ["", f"Invoices posted in 2024 are left out of the year columns but count in the shares. Parts suppliers only: "
              f"{names[PRICE_RAISER]} {pct(parts_spend[PRICE_RAISER] / ps)} of parts spend {clp(ps)}."]

    before = defaultdict(lambda: [0, 0, 0.0])
    for p in invoiced:
        b = before[p["vendor"]]
        b[1] += 1
        if p["inv_date"] < p["created"]:
            b[0] += 1
            b[2] += p["gross"]
    nb = sum(b[0] for b in before.values())
    lines += ["", f"Invoices dated before their purchase order (`A_SupplierInvoice.DocumentDate` < `A_PurchaseOrder.CreationDate`): {nb} of "
              f"{len(invoiced)}, gross {clp(sum(b[2] for b in before.values()))}.", "",
              "| Supplier | Name | Invoices before PO | Invoices | Gross amount |", "| --- | --- | --- | --- | --- |"]
    for num, (k, n, amt) in sorted(before.items(), key=lambda kv: -kv[1][0]):
        if k:
            lines.append(f"| {num} | {names[num]} | {k} | {n} | {clp(amt)} |")

    late = defaultdict(lambda: [0, 0, 0])
    for p in pos:
        if p["gr"] and p["kind"] != "service":
            half = f"{p['gr'].year}-S{1 if p['gr'].month <= 6 else 2}"
            d = (p["gr"] - p["planned"]).days
            for it in p["items"]:
                c = late[(p["vendor"], half)]
                c[1] += 1
                if d > 0:
                    c[0] += 1
                    c[2] += d
    halves = sorted({h for _v, h in late})
    lines += ["", "Late goods receipts: share of received purchase order items whose goods receipt `PostingDate` is after the schedule line "
              "`ScheduleLineDeliveryDate`, and average days late of the late ones, by half year of the receipt.", "",
              "| Supplier | Name | " + " | ".join(halves) + " |", "| --- | --- |" + " --- |" * len(halves)]
    for num in sorted({v for v, _h in late}):
        cells = []
        for h in halves:
            k, n, dsum = late.get((num, h), (0, 0, 0))
            cells.append(f"{pct(k / n)} / {dsum / k:.1f} d ({n})" if k else (f"0 % ({n})" if n else "-"))
        lines.append(f"| {num} | {names[num]} | " + " | ".join(cells) + " |")
    t12 = [p for p in pos if p["vendor"] == LATE_SUPPLIER and p["gr"] and p["gr"] >= date(2026, 7, 1)]
    by_plant = defaultdict(list)
    for p in t12:
        by_plant[p["plant"]].append((p["gr"] - p["planned"]).days)
    lines += ["", f"{names[LATE_SUPPLIER]} from 2026-07-01, average days late per goods receipt by plant: " +
              ", ".join(f"{pl} {sum(v) / len(v):.1f} d ({len(v)} receipts)" for pl, v in sorted(by_plant.items())) + "."]

    hist = defaultdict(list)
    for p in pos:
        if p["kind"] == "part":
            for it in p["items"]:
                hist[(it["material"], p["plant"])].append((p["created"], p["number"], it["item"], it["price"], it["qty"], p["vendor"]))
    jumps = defaultdict(lambda: [0, 0, 0.0])
    for key, rows in hist.items():
        rows.sort()
        for prev, cur in zip(rows, rows[1:]):
            j = jumps[(cur[5], cur[0].year)]
            j[1] += 1
            if cur[3] > prev[3] * 1.05:
                j[0] += 1
                j[2] += (cur[3] - prev[3]) * cur[4]
    lines += ["", "Parts purchase order items priced more than 5 % above the previous purchase order item of the same material and plant "
              "(by `PurchaseOrderDate`, then purchase order number; unit price `NetPriceAmount` / `NetPriceQuantity`). "
              "Extra cost = (price - previous price) x quantity.", "",
              "| Supplier | Name | Year | Items above | Items compared | Extra cost |", "| --- | --- | --- | --- | --- | --- |"]
    for (num, y), (k, n, extra) in sorted(jumps.items()):
        if k:
            lines.append(f"| {num} | {names[num]} | {y} | {k} | {n} | {clp(extra)} |")
    FACTS.add("SAP purchasing: Velmora Automotriz", lines)


def quarter(d):
    return f"{d.year}-T{(d.month - 1) // 3 + 1}"


class WorkingCapital:
    """Receivables, payables, stock and the 90-day billing and cost of sales at a date."""

    def __init__(self, bills, ar, pur, receipts, consumed):
        self.bills, self.ar, self.ap = bills, ar, pur["ap"]
        price = pur["part_price"]
        self.rec_by_date = sorted([(r[0], r[3] * MAT[r[2]].cost) for r in receipts] +
                                  [(p["gr"], it["qty"] * price[(it["material"], p["plant"])]) for p in pur["pos"]
                                   if p["kind"] == "part" and p["gr"] for it in p["items"]])
        self.con_by_date = sorted([(dl["gi"], q * mat.cost) for dl, di, b, q, mat in consumed] +
                                  [(d, q * price[(code, plant)]) for d, plant, code, q in pur["consumption"]])

    def window(self, x, field):
        lo = x - timedelta(days=89)
        return sum(field(r) for r in self.bills if lo <= r["gi"] <= x)

    def ar_open(self, x, cust=None, overdue_over=None):
        tot = 0
        for a in self.ar:
            if a["posted"] <= x and (a["paid"] is None or a["paid"] > x):
                if cust and a["cust"].name != cust:
                    continue
                if overdue_over is not None and (x - a["due"]).days <= overdue_over:
                    continue
                tot += a["amount"]
        return tot

    def ap_open(self, x):
        return sum(a["amount"] for a in self.ap if a["posted"] <= x and (a["paid"] is None or a["paid"] > x))

    def inventory(self, x):
        return sum(v for d, v in self.rec_by_date if d <= x) - sum(v for d, v in self.con_by_date if d <= x)

    def at(self, x):
        """(x, receivables, billing 90 d, stock, payables, cost 90 d, DSO, DIO, DPO)."""
        sales = self.window(x, lambda d: d["gross"])
        cogs = self.window(x, lambda d: d["cost"])
        return (x, self.ar_open(x), sales, self.inventory(x), self.ap_open(x), cogs,
                self.ar_open(x) / sales * 90, self.inventory(x) / cogs * 90, self.ap_open(x) / cogs * 90)


def sap_facts(orders, bills, ar, pur, receipts, consumed, lots_left, sets):
    ends = [month_end(y, m) for y, m in MONTHS if month_end(y, m) < CUTOFF] + [CUTOFF]
    wc = WorkingCapital(bills, ar, pur, receipts, consumed)
    ar_open = wc.ar_open
    series = [wc.at(x) for x in ends]

    lines = ["Rows per entity set:", "", "| Service / entity set | Rows |", "| --- | --- |"]
    lines += [f"| `{s}/{e}` | {len(rows)} |" for (s, e), rows in sorted(sets.items())]
    lines += ["", "Working capital at each month end (the last row is the cut-off). 90-day windows: "
              "DSO = open receivables / gross billing of the last 90 days x 90; DIO = stock value (vehicles and parts, quantity from material "
              "documents x `MovingAveragePrice`) / cost of sales of the last 90 days x 90; "
              "DPO = open payables / cost of sales of the last 90 days x 90; CCC = DSO + DIO - DPO. "
              "Receivables start in January 2025, so read the series from April 2025.", "",
              "| Date | Receivables | Billing 90 d | Stock | Payables | Cost 90 d | DSO | DIO | DPO | CCC |",
              "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"]
    for x, arv, sales, inv, apv, cogs, dso, dio, dpo in series:
        lines.append(f"| {x} | {clp(arv)} | {clp(sales)} | {clp(inv)} | {clp(apv)} | {clp(cogs)} | {dso:.1f} | {dio:.1f} | {dpo:.1f} | {round(dso, 1) + round(dio, 1) - round(dpo, 1):.1f} |")

    # OTIF per plant and quarter, by requested delivery date
    otif = defaultdict(lambda: [0, 0])
    for o in orders:
        if o["requested"] < CUTOFF:
            k = (o["plant"], quarter(o["requested"]))
            otif[k][1] += 1
            otif[k][0] += otif_by_order(o)
    qs = sorted({q for _p, q in otif})
    lines += ["", "OTIF per plant and quarter of the requested delivery date (orders with a requested date before the cut-off; "
              "an order is OTIF when every item reached its quantity with goods issues on or before the requested date):", "",
              "| Quarter | " + " | ".join(f"{p} {PLANTS[p]}" for p in PLANTS) + " |", "| --- |" + " --- |" * len(PLANTS)]
    for q in qs:
        cells = []
        for p in PLANTS:
            ok, n = otif[(p, q)]
            cells.append(f"{pct(ok / n) if n else '-'} ({ok}/{n})")
        lines.append(f"| {q} | " + " | ".join(cells) + " |")

    blocked = [o for o in orders if o["credit"] == "B"]
    over3 = [o for o in blocked if (CUTOFF - o["created"]).days > 3]
    lines += ["", f"Orders blocked by credit at the cut-off (`TotalCreditCheckStatus` = B): {len(blocked)}, "
              f"net value {clp(sum(o['net'] for o in blocked))}. Blocked more than 3 days: {len(over3)}, "
              f"net value {clp(sum(o['net'] for o in over3))}.", "",
              "| Order | Customer | Created | Days blocked | Net value |", "| --- | --- | --- | --- | --- |"]
    for o in sorted(blocked, key=lambda o: o["created"]):
        lines.append(f"| {o['number']} | {o['cust'].name} | {o['created']} | {(CUTOFF - o['created']).days} | {clp(o['net'])} |")
    rel = defaultdict(list)
    for o in orders:
        if o["deliveries"] and o["credit"] in ("A", "D"):
            rel[(o["credit"], o["created"].year)].append((o["deliveries"][0]["created"] - o["created"]).days)
    lines += ["", "Days from order to first delivery, by credit status (D = released by the credit area):", "",
              "| Status | Year | Orders | Average days |", "| --- | --- | --- | --- |"]
    for k in sorted(rel):
        v = rel[k]
        lines.append(f"| {k[0]} | {k[1]} | {len(v)} | {sum(v) / len(v):.2f} |")

    lines += ["", f"Receivables of {RISK_FLEET} overdue more than 90 days, at each month end:", "",
              "| Date | Overdue > 90 days | All open |", "| --- | --- | --- |"]
    for x in ends:
        if x >= date(2026, 5, 31):
            lines.append(f"| {x} | {clp(ar_open(x, RISK_FLEET, 90))} | {clp(ar_open(x, RISK_FLEET))} |")
    buckets = defaultdict(float)
    for a in ar:
        if a["posted"] <= CUTOFF and a["paid"] is None:
            d = (CUTOFF - a["due"]).days
            b = "Por vencer" if d <= 0 else "1-30" if d <= 30 else "31-60" if d <= 60 else "61-90" if d <= 90 else "> 90"
            buckets[b] += a["amount"]
    lines += ["", "Receivables aging at the cut-off (days past `NetDueDate`):", "", "| Bucket | Amount |", "| --- | --- |"]
    lines += [f"| {b} | {clp(buckets[b])} |" for b in ["Por vencer", "1-30", "31-60", "61-90", "> 90"]]
    by_cust = defaultdict(float)
    for a in ar:
        if a["paid"] is None and (CUTOFF - a["due"]).days > 90:
            by_cust[a["cust"].name] += a["amount"]
    lines += ["", "Customers with receivables more than 90 days overdue at the cut-off: " +
              ", ".join(f"{k} {clp(v)}" for k, v in sorted(by_cust.items(), key=lambda kv: -kv[1]))]

    total_stock = sum(l[2] * MAT[mc].cost for (p, mc), ls in lots_left.items() for l in ls)
    old = defaultdict(lambda: [0, 0.0, None])
    for (p, mc), ls in lots_left.items():
        for b, d, q in ls:
            if (CUTOFF - d).days > 120:
                o = old[(p, mc)]
                o[0] += q
                o[1] += q * MAT[mc].cost
                o[2] = d if o[2] is None or d < o[2] else o[2]
    old_value = sum(v[1] for v in old.values())
    lines += ["", f"Stock at the cut-off: {sum(l[2] for ls in lots_left.values() for l in ls)} vehicles, value {clp(total_stock)} "
              "(quantity from material documents, value at `MovingAveragePrice`). "
              f"Lots received more than 120 days before the cut-off: value {clp(old_value)} ({pct(old_value / total_stock)} of the stock).", "",
              "| Plant | Material | Description | Vehicles > 120 days | Value | Oldest receipt |", "| --- | --- | --- | --- | --- | --- |"]
    for (p, mc), (q, v, d) in sorted(old.items(), key=lambda kv: -kv[1][1]):
        lines.append(f"| {p} | {mc} | {MAT[mc].description} | {q} | {clp(v)} | {d} |")
    FACTS.add("SAP S/4HANA: Velmora Automotriz", lines)
    return series


def build_sap_all(rng, ours_expected):
    dealers, fleets = make_customers(rng)
    orders = build_orders(rng, ours_expected, dealers, fleets)
    deliveries = build_deliveries(rng, orders)
    bills, ar = build_billing(rng, deliveries)
    receipts, consumed, lots_left = build_inventory(rng, deliveries)
    sets = sap_records(rng, dealers, fleets, orders, deliveries, bills, ar, receipts, consumed)
    pur = sap_finance_and_stock(rng, sets, ar, receipts, consumed)
    write_json(DATOS / "sap" / "schema.json", esquemas.sap_schema())
    for (service, entity_set), rows in sets.items():
        write_jsonl(DATOS / "sap" / f"{service}__{entity_set}.jsonl", rows)
    series = sap_facts(orders, bills, ar, pur, receipts, consumed, lots_left, sets)
    p2p_facts(pur)
    return {"dealers": dealers, "fleets": fleets, "orders": orders, "deliveries": deliveries, "bills": bills, "ar": ar,
            "pur": pur, "receipts": receipts, "consumed": consumed, "lots_left": lots_left, "series": series, "sets": sets}


# ---------------------------------------------------------------- Salesforce (Velmora)

NOMBRES = ["Camila", "Valentina", "Francisca", "Javiera", "Constanza", "Catalina", "Fernanda", "Daniela", "Antonia", "Isidora",
           "Josefa", "Martina", "Florencia", "Paula", "Carolina", "Sofía", "Macarena", "Bárbara", "Trinidad", "Ignacia",
           "Matías", "Benjamín", "Vicente", "Martín", "Sebastián", "Diego", "Nicolás", "Joaquín", "Tomás", "Felipe",
           "Cristóbal", "Ignacio", "Gonzalo", "Rodrigo", "Andrés", "Pablo", "Francisco", "Maximiliano", "Agustín", "Lucas"]
APELLIDOS = ["González", "Muñoz", "Rojas", "Díaz", "Pérez", "Soto", "Contreras", "Silva", "Martínez", "Sepúlveda",
             "Morales", "Rodríguez", "López", "Fuentes", "Hernández", "Torres", "Araya", "Flores", "Espinoza", "Valenzuela",
             "Castillo", "Tapia", "Reyes", "Gutiérrez", "Castro", "Pizarro", "Álvarez", "Vásquez", "Sánchez", "Fernández",
             "Ramírez", "Carrasco", "Gómez", "Cortés", "Herrera", "Núñez", "Jara", "Vergara", "Rivera", "Figueroa"]
SOURCES = {"Web": 0.40, "Showroom": 0.22, "Campaña digital": 0.15, "Referido": 0.08, "Evento": 0.08, "Teléfono": 0.07}
FOLLOW_MEDIAN_H = {"Showroom": 0.25, "Teléfono": 0.5, "Referido": 3, "Web": 14, "Evento": 26, "Campaña digital": 48}
NEVER_CALLED = {"Showroom": 0.02, "Teléfono": 0.05, "Referido": 0.10, "Web": 0.12, "Evento": 0.14, "Campaña digital": 0.25}
CONVERT_BASE = {"Showroom": 0.60, "Teléfono": 0.50, "Referido": 0.60, "Web": 0.36, "Evento": 0.34, "Campaña digital": 0.30}
PROB = {"Prospección": 10, "Prueba de manejo": 25, "Cotización": 50, "Negociación": 75, "Cerrada ganada": 100, "Cerrada perdida": 0}
FORECAST = {"Prospección": ("Pipeline", "Pipeline"), "Prueba de manejo": ("Pipeline", "Pipeline"), "Cotización": ("Best Case", "BestCase"),
            "Negociación": ("Commit", "Forecast"), "Cerrada ganada": ("Closed", "Closed"), "Cerrada perdida": ("Omitted", "Omitted")}
STALL_DEALERS = {"Automotora Queltehue", "Automotora Cachaña", "Automotora Bandurria"}


def ascii_lower(s):
    return "".join(c for c in unicodedata.normalize("NFD", s) if unicodedata.category(c) != "Mn").lower().replace(" ", "")


def local_dt(rng, d, start=9, end=20):
    """A Chilean business-hours moment of day d, as UTC (Chile is UTC-3 in summer, UTC-4 in winter)."""
    offset = 3 if d.month in (1, 2, 3, 10, 11, 12) else 4
    seconds = rng.randrange(start * 3600, end * 3600)
    return datetime(d.year, d.month, d.day) + timedelta(seconds=seconds, hours=offset)


class Ids:
    def __init__(self):
        self.n = defaultdict(int)

    def __call__(self, prefix):
        self.n[prefix] += 1
        return sf_id(prefix, 1000 + self.n[prefix])


def campaigns_for(ids):
    out = []
    specs = [
        ("Lanzamiento Glaciar Híbrido", "Lanzamiento", date(2026, 3, 2), date(2026, 5, 31), 180_000_000),
        ("Feria Automotriz de Santiago 2025", "Evento", date(2025, 10, 2), date(2025, 10, 12), 95_000_000),
        ("Feria Automotriz de Santiago 2026", "Evento", date(2026, 10, 1), date(2026, 10, 11), 105_000_000),
        ("Ruta Pickup Norte 2026", "Evento", date(2026, 4, 6), date(2026, 6, 30), 60_000_000),
    ]
    for y in (2025, 2026):
        for half, (a, b) in enumerate(((1, 6), (7, 12))):
            for brand in MARCAS.values():
                specs.append((f"Digital {brand} {y} {'S1' if half == 0 else 'S2'}", "Digital", date(y, a, 1),
                              min(month_end(y, b), date(2026, 12, 31)), 40_000_000))
    for name, typ, a, b, budget in specs:
        status = "Completada" if b < CUTOFF else "En curso" if a <= CUTOFF else "Planificada"
        out.append({"Id": ids("701"), "Name": name, "Type": typ, "Status": status, "StartDate": iso(a), "EndDate": iso(b),
                    "IsActive": status == "En curso", "BudgetedCost": budget,
                    "ActualCost": budget if status == "Completada" else round(budget * 0.6)})
    return out


def campaign_of(rng, camps, source, brand_name, d):
    if source == "Evento":
        cands = [c for c in camps if c["Type"] in ("Evento", "Lanzamiento") and c["StartDate"] <= iso(d) <= c["EndDate"]]
    elif source == "Campaña digital":
        cands = [c for c in camps if c["Type"] == "Digital" and brand_name in c["Name"] and c["StartDate"] <= iso(d) <= c["EndDate"]]
    else:
        return None
    return rng.choice(cands)["Id"] if cands else None


def opp_timeline(rng, t0, kind, dealer_name, slipper):
    """Stage changes, close-date moves and the close of one opportunity, cut at the cut-off date."""
    stalled_dealer = dealer_name in STALL_DEALERS or kind == "fleet"
    if kind == "fleet":
        path = ["Prospección", "Cotización", "Negociación"]
        p_next = {"Prospección": 0.85, "Cotización": 0.72, "Negociación": 0.68}
        dur = {"Prospección": (3, 15), "Cotización": (7, 30), "Negociación": (5, 25)}
    else:
        path = ["Prospección", "Prueba de manejo", "Cotización", "Negociación"]
        p_next = {"Prospección": 0.76, "Prueba de manejo": 0.80, "Cotización": 0.74, "Negociación": 0.76}
        if dealer_name == SLOW_DEALER:
            p_next.update({"Prueba de manejo": 0.36, "Negociación": 0.42})
        dur = {"Prospección": (0.5, 6), "Prueba de manejo": (1, 8), "Cotización": (2, 14), "Negociación": (1, 10)}
    events = [(t0, "stage", "Prospección")]
    t = t0
    for i, stage in enumerate(path):
        a, b = dur[stage]
        d = rng.uniform(a, b)
        if stage == "Cotización" and date(2026, 8, 1) <= t.date() <= date(2026, 11, 20):
            if rng.random() < (0.6 if stalled_dealer else 0.12):
                d = rng.uniform(90, 220)
        if slipper and stage == "Negociación":
            d = 400
        t = t + timedelta(days=d)
        if rng.random() >= p_next[stage]:
            events.append((t, "stage", "Cerrada perdida"))
            break
        nxt = path[i + 1] if i + 1 < len(path) else "Cerrada ganada"
        events.append((t, "stage", nxt))
    return events


def build_salesforce(rng, sap, ours_expected):
    ids = Ids()
    dealers, fleets = sap["dealers"], sap["fleets"]
    objs = defaultdict(list)
    users = []

    def user(first, last, title, dept, company, account=None, utype="Standard", manager=None):
        u = {"Id": ids("005"), "FirstName": first, "LastName": last, "Name": f"{first} {last}",
             "Username": f"{ascii_lower(first)}.{ascii_lower(last)}{len(users) + 1}@velmora.example.com",
             "Email": f"{ascii_lower(first)}.{ascii_lower(last)}{len(users) + 1}@example.com", "IsActive": True, "Title": title,
             "Department": dept, "CompanyName": company, "AccountId": account, "UserType": utype,
             "CreatedDate": sf_dt(datetime(2024, 3, 1, 13, 0) + timedelta(days=len(users))), "ManagerId": manager}
        users.append(u)
        return u

    names = [(f, l) for f in NOMBRES for l in APELLIDOS]
    rng.shuffle(names)
    names = iter(names)
    boss = user(*next(names), "Gerente comercial", "Comercial", "Velmora Automotriz")
    fleet_boss = user(*next(names), "Jefa de flotas", "Ventas flotas", "Velmora Automotriz", manager=boss["Id"])
    fleet_reps = [user(*next(names), "Ejecutivo de flotas", "Ventas flotas", "Velmora Automotriz", manager=fleet_boss["Id"]) for _ in range(6)]
    accounts = []

    def account(name, typ, number=None, region=None, city=None, owner=None, partner=False, created=None):
        a = {"Id": ids("001"), "Name": name, "Type": typ, "AccountNumber": number, "BillingState": REG[region][1] if region else None,
             "BillingCity": city, "BillingCountry": "Chile", "Industry": None, "OwnerId": owner,
             "CreatedDate": sf_dt(created or datetime(2024, 3, 4, 14, 0)), "IsPartner": partner, "ParentId": None}
        accounts.append(a)
        return a

    dealer_acc, dealer_reps = {}, {}
    for d in dealers:
        dealer_acc[d.number] = account(d.name, "Concesionario", d.number, d.region, d.city, boss["Id"], True)
        nreps = max(1, min(4, round(d.weight * len([x for x in dealers if x.region == d.region]) * (3 if d.region == "13" else 2))))
        dealer_reps[d.number] = [user(*next(names), "Ejecutivo de ventas", "Ventas", d.name, dealer_acc[d.number]["Id"], "PowerPartner")
                                 for _ in range(nreps)]
    fleet_acc = {f.number: account(f.name, "Flota", f.number, f.region, f.city, fleet_reps[i % 6]["Id"]) for i, f in enumerate(fleets)}
    camps = campaigns_for(ids)
    pricebook = {"Id": ids("01s"), "Name": "Lista de precios estándar", "IsActive": True, "IsStandard": True}
    products, entries = {}, {}
    for mat in MATERIALS:
        p = {"Id": ids("01t"), "Name": mat.description, "ProductCode": mat.code, "Family": MARCAS[mat.brand], "IsActive": True,
             "Description": f"Segmento {SEGMENTOS[mat.seg][1]}", "StockKeepingUnit": mat.code, "QuantityUnitOfMeasure": "Each"}
        products[mat.code] = p
        entries[mat.code] = {"Id": ids("01u"), "Pricebook2Id": pricebook["Id"], "Product2Id": p["Id"],
                             "UnitPrice": round(mat.list_price * (1 + IVA), -4), "IsActive": True, "ProductCode": mat.code}

    dealer_w = {d.number: REG[d.region][3] * d.weight for d in dealers}
    leads, opps, history, lines = [], [], [], []

    def product_for(d, y, m):
        exp = ours_expected[(y, m)]
        w = {mat.code: exp.get((d.region, mat.code), 0) * (0.15 if mat.seg == "CAMLIV" else 1.0)
             for mat in MATERIALS if mat.brand in d.brands}
        return MAT[pick(rng, w)]

    def add_opp(kind, t0, owner, acc_id, partner_id, source, campaign, items, slipper=False, dealer_name=""):
        oid = ids("006")
        amount = sum(q * up for _mat, q, up, _disc in items)
        close = (t0 + timedelta(days=30 if kind == "b2c" else 60)).date()
        events = opp_timeline(rng, t0, kind, dealer_name, slipper)
        rows = []
        stage, last_change = "Prospección", t0
        prev_amount, prev_close = None, None

        def hist(t, st, amt, cd):
            nonlocal prev_amount, prev_close
            rows.append({"Id": None, "OpportunityId": oid, "CreatedDate": sf_dt(t), "CreatedById": owner, "StageName": st,
                         "Amount": amt, "ExpectedRevenue": round(amt * PROB[st] / 100), "CloseDate": iso(cd), "Probability": PROB[st],
                         "ForecastCategory": FORECAST[st][1], "PrevAmount": prev_amount, "PrevCloseDate": iso(prev_close),
                         "_t": t})
            prev_amount, prev_close = amt, cd

        final_amount = sum(q * up * (1 - disc / 100) for _mat, q, up, disc in items)
        hist(t0, stage, amount, close)
        pushes_later_month = 0
        for t, _kind, st in events[1:]:
            # close-date moves while the opportunity waits for its next stage
            while close < min(t.date(), CUTOFF):
                when = datetime(close.year, close.month, close.day) + timedelta(hours=rng.randint(12, 60))
                if when > t or when.date() > CUTOFF:
                    break
                new = close + timedelta(days=rng.randint(8, 15) if slipper else rng.randint(10, 25))
                if (new.year, new.month) > (close.year, close.month):
                    pushes_later_month += 1
                close = new
                hist(when, stage, prev_amount, close)
            if t.date() > CUTOFF:
                break
            amt = round(final_amount) if st in ("Cotización", "Negociación", "Cerrada ganada") else prev_amount
            if st.startswith("Cerrada"):
                cd = t.date()
                if (cd.year, cd.month) > (close.year, close.month):
                    pushes_later_month += 1
                close = cd
            stage, last_change = st, t
            hist(t, st, amt, close)
        else:
            pass
        if not stage.startswith("Cerrada"):
            while close < CUTOFF:
                when = datetime(close.year, close.month, close.day) + timedelta(hours=rng.randint(12, 60))
                if when.date() > CUTOFF:
                    break
                new = close + timedelta(days=rng.randint(8, 15) if slipper else rng.randint(10, 25))
                if (new.year, new.month) > (close.year, close.month):
                    pushes_later_month += 1
                close = new
                hist(when, stage, prev_amount, close)
        for r in rows:
            r["Id"] = ids("008")
        history.extend(rows)
        mats = [mat for mat, *_ in items]
        name = f"{mats[0].description} · {'Flota' if kind == 'fleet' else 'Particular'}"
        opp = {"Id": oid, "Name": name, "AccountId": acc_id, "OwnerId": owner, "StageName": stage, "Amount": prev_amount,
               "CloseDate": iso(close), "CreatedDate": sf_dt(t0), "IsClosed": stage.startswith("Cerrada"),
               "IsWon": stage == "Cerrada ganada", "LeadSource": source, "Probability": PROB[stage],
               "ForecastCategoryName": FORECAST[stage][0], "Type": "Flota" if kind == "fleet" else "Particular",
               "CampaignId": campaign, "PartnerAccountId": partner_id, "Pricebook2Id": pricebook["Id"],
               "LastStageChangeDate": sf_dt(last_change), "PushCount": pushes_later_month, "HasOpportunityLineItem": True,
               "LastModifiedDate": sf_dt(max(r["_t"] for r in rows))}
        opps.append(opp)
        for mat, q, up, disc in items:
            lines.append({"Id": ids("00k"), "OpportunityId": oid, "Product2Id": products[mat.code]["Id"],
                          "PricebookEntryId": entries[mat.code]["Id"], "Quantity": q, "UnitPrice": up,
                          "TotalPrice": round(q * up * (1 - disc / 100)), "ListPrice": entries[mat.code]["UnitPrice"],
                          "Discount": disc, "ProductCode": mat.code, "Name": mat.description})
        return opp

    total_leads = 15000
    month_w = {ym: SEASON[ym[1]] * (1.06 if ym[0] == 2026 else 1.0) * month_days(*ym) / calendar.monthrange(*ym)[1] for ym in MONTHS}
    wsum = sum(month_w.values())
    lead_n = 0
    for y, m in MONTHS:
        for _ in range(round(total_leads * month_w[(y, m)] / wsum)):
            lead_n += 1
            dnum = pick(rng, dealer_w)
            d = next(x for x in dealers if x.number == dnum)
            source = pick(rng, SOURCES)
            day = rand_day(rng, y, m)
            created = local_dt(rng, day, 0 if source in ("Web", "Campaña digital") else 9, 24 if source in ("Web", "Campaña digital") else 20)
            if created.date() > CUTOFF:
                created = local_dt(rng, CUTOFF, 9, 12)
            owner = rng.choice(dealer_reps[d.number])
            first, last = rng.choice(NOMBRES), rng.choice(APELLIDOS)
            called = None
            if rng.random() >= NEVER_CALLED[source]:
                hours = FOLLOW_MEDIAN_H[source] * math.exp(rng.gauss(0, 0.8))
                c = created + timedelta(hours=hours)
                called = c if c.date() <= CUTOFF else None
            if called is None:
                factor = 0.10
            else:
                h = (called - created).total_seconds() / 3600
                factor = 1.0 if h < 4 else 0.85 if h < 24 else 0.65 if h < 72 else 0.45
            converted = None
            if rng.random() < CONVERT_BASE[source] * factor:
                base = called or created + timedelta(days=rng.randint(2, 10))
                conv = base + timedelta(days=rng.uniform(0, 4))
                converted = conv if conv.date() <= CUTOFF else None
            lead = {"Id": ids("00Q"), "FirstName": first, "LastName": last, "Name": f"{first} {last}", "Company": "Particular",
                    "LeadSource": source, "CreatedDate": sf_dt(created), "OwnerId": owner["Id"], "State": REG[d.region][1],
                    "City": d.city, "Country": "Chile", "Email": f"{ascii_lower(first)}.{ascii_lower(last)}{lead_n}@example.com",
                    "Rating": rng.choice(["Caliente", "Tibio", "Tibio", "Frío"]), "PartnerAccountId": dealer_acc[d.number]["Id"],
                    "FirstCallDateTime": sf_dt(called),
                    "FirstEmailDateTime": sf_dt(created + timedelta(minutes=rng.randint(2, 30))) if source in ("Web", "Campaña digital") else None,
                    "IsConverted": False, "ConvertedDate": None, "ConvertedOpportunityId": None, "ConvertedAccountId": None}
            age = (CUTOFF - created.date()).days
            if converted:
                acc = account(f"{first} {last}", "Particular", None, d.region, d.city, owner["Id"], False, converted)
                mat = product_for(d, converted.year, converted.month)
                up = entries[mat.code]["UnitPrice"]
                disc = round(rng.uniform(0, 6), 1)
                slipper = date(2026, 8, 1) <= converted.date() <= date(2026, 10, 31) and rng.random() < 0.10
                camp = campaign_of(rng, camps, source, MARCAS[mat.brand], converted.date())
                opp = add_opp("b2c", converted, owner["Id"], acc["Id"], dealer_acc[d.number]["Id"], source, camp,
                              [(mat, 1, up, disc)], slipper, d.name)
                lead.update({"Status": "Convertido", "IsConverted": True, "ConvertedDate": iso(converted.date()),
                             "ConvertedOpportunityId": opp["Id"], "ConvertedAccountId": acc["Id"]})
                lead["LastActivityDate"] = iso(converted.date())
            else:
                if called is None:
                    lead["Status"] = "Nuevo" if age < 30 else "Descartado"
                elif age < 45:
                    lead["Status"] = rng.choice(["Contactado", "Calificado"])
                else:
                    lead["Status"] = "Descartado"
                lead["LastActivityDate"] = iso(called.date()) if called else None
            leads.append(lead)

    for y, m in MONTHS:
        for _ in range(round(500 * month_w[(y, m)] / wsum)):
            f = rng.choice(fleets)
            day = rand_day(rng, y, m)
            t0 = local_dt(rng, day)
            if t0.date() > CUTOFF:
                continue
            segs = f.prefs
            items = []
            for _k in range(rng.choice((1, 1, 2))):
                seg = pick(rng, segs)
                mat = rng.choice([x for x in MATERIALS if x.seg == seg])
                if any(i[0] is mat for i in items):
                    continue
                up = round(mat.list_price * 0.87 * (1 + IVA), -4)
                items.append((mat, rng.randint(3, 30), up, round(rng.uniform(0, 4), 1)))
            owner = fleet_acc[f.number]["OwnerId"]
            slipper = date(2026, 8, 1) <= t0.date() <= date(2026, 10, 31) and rng.random() < 0.25
            add_opp("fleet", t0, owner, fleet_acc[f.number]["Id"], None, "Venta directa", None, items, slipper)

    for h in history:
        del h["_t"]
    objs["User"] = [esquemas.sf_row("User", u) for u in users]
    objs["Account"] = [esquemas.sf_row("Account", a) for a in accounts]
    objs["Lead"] = [esquemas.sf_row("Lead", x) for x in leads]
    objs["Opportunity"] = [esquemas.sf_row("Opportunity", x) for x in opps]
    objs["OpportunityHistory"] = [esquemas.sf_row("OpportunityHistory", x) for x in history]
    objs["Product2"] = [esquemas.sf_row("Product2", x) for x in products.values()]
    objs["Pricebook2"] = [esquemas.sf_row("Pricebook2", pricebook)]
    objs["PricebookEntry"] = [esquemas.sf_row("PricebookEntry", x) for x in entries.values()]
    objs["OpportunityLineItem"] = [esquemas.sf_row("OpportunityLineItem", x) for x in lines]
    objs["Campaign"] = [esquemas.sf_row("Campaign", x) for x in camps]
    write_json(DATOS / "salesforce" / "schema.json", esquemas.salesforce_schema())
    for name, rows in objs.items():
        write_jsonl(DATOS / "salesforce" / f"{name}.jsonl", rows)
    salesforce_facts(objs, dealer_acc)
    return objs


def parse_sf(t):
    return datetime.strptime(t, "%Y-%m-%dT%H:%M:%SZ")


def median(v):
    v = sorted(v)
    n = len(v)
    return (v[n // 2] if n % 2 else (v[n // 2 - 1] + v[n // 2]) / 2) if n else 0


def salesforce_facts(objs, dealer_acc):
    opps, hist, leads = objs["Opportunity"], objs["OpportunityHistory"], objs["Lead"]
    reached = defaultdict(set)
    for h in hist:
        reached[h["OpportunityId"]].add(h["StageName"])
    acc_name = {a["Id"]: a["Name"] for a in objs["Account"]}
    lines = ["Rows per object:", "", "| Object | Rows |", "| --- | --- |"] + [f"| `{k}` | {len(v)} |" for k, v in objs.items()]
    closed = [o for o in opps if o["IsClosed"]]
    for y in (2025, 2026):
        cy = [o for o in closed if o["CloseDate"].startswith(str(y))]
        won = sum(o["IsWon"] for o in cy)
        lines.append("")
        lines.append(f"Win rate {y} (won / closed, by `CloseDate`): {won} / {len(cy)} = {pct(won / len(cy))}.")
    td = defaultdict(lambda: [0, 0])
    for o in closed:
        if o["Type"] == "Particular" and "Prueba de manejo" in reached[o["Id"]]:
            k = acc_name.get(o["PartnerAccountId"])
            td[k][1] += 1
            td[k][0] += o["IsWon"]
    net_w = sum(v[0] for k, v in td.items() if k != SLOW_DEALER)
    net_n = sum(v[1] for k, v in td.items() if k != SLOW_DEALER)
    sw, sn = td[SLOW_DEALER]
    lines += ["", f"Test drive to sale (closed opportunities that reached `Prueba de manejo`; won / closed): "
              f"{SLOW_DEALER} {sw}/{sn} = {pct(sw / sn)}; rest of the network {net_w}/{net_n} = {pct(net_w / net_n)}."]
    cut = datetime(CUTOFF.year, CUTOFF.month, CUTOFF.day) - timedelta(days=30)
    stalled = [o for o in opps if not o["IsClosed"] and o["StageName"] == "Cotización" and parse_sf(o["LastStageChangeDate"]) < cut]
    by = defaultdict(int)
    for o in stalled:
        by[acc_name.get(o["PartnerAccountId"]) or "Flotas (venta directa)"] += 1
    lines += ["", f"Open opportunities in `Cotización` whose last stage change is more than 30 days before the cut-off "
              f"(`LastStageChangeDate` < {cut.date()}): {len(stalled)}, amount {clp(sum(o['Amount'] for o in stalled))}. "
              "Most: " + ", ".join(f"{k} {v}" for k, v in sorted(by.items(), key=lambda kv: -kv[1])[:5]) + "."]
    q4 = defaultdict(int)
    for h in hist:
        if h["PrevCloseDate"] and h["CloseDate"] > h["PrevCloseDate"] and "2026-10-01" <= h["CreatedDate"][:10] <= iso(CUTOFF):
            if h["StageName"] not in ("Cerrada ganada", "Cerrada perdida"):
                q4[h["OpportunityId"]] += 1
    multi = [o for o in opps if q4.get(o["Id"], 0) >= 3]
    lines += ["", f"Opportunities whose close date moved later 3 or more times between 2026-10-01 and the cut-off "
              f"(`OpportunityHistory` rows with `CloseDate` > `PrevCloseDate`, open stages): {len(multi)}, "
              f"amount {clp(sum(o['Amount'] for o in multi))}; still open {sum(not o['IsClosed'] for o in multi)}."]
    follow = defaultdict(list)
    never = defaultdict(lambda: [0, 0])
    for x in leads:
        never[x["LeadSource"]][1] += 1
        if x["FirstCallDateTime"]:
            follow[x["LeadSource"]].append((parse_sf(x["FirstCallDateTime"]) - parse_sf(x["CreatedDate"])).total_seconds() / 3600)
        else:
            never[x["LeadSource"]][0] += 1
    lines += ["", "Lead follow-up (`FirstCallDateTime` - `CreatedDate`), all leads:", "",
              "| Source | Leads | Median hours | Never called |", "| --- | --- | --- | --- |"]
    for src in sorted(never, key=lambda s: median(follow[s])):
        lines.append(f"| {src} | {never[src][1]} | {median(follow[src]):.1f} | {pct(never[src][0] / never[src][1])} |")
    conv = sum(x["IsConverted"] for x in leads)
    lines += ["", f"Leads converted: {conv} of {len(leads)} ({pct(conv / len(leads))})."]
    cyc = defaultdict(list)
    for o in opps:
        if o["IsWon"]:
            cyc[o["Type"]].append((date.fromisoformat(o["CloseDate"]) - parse_sf(o["CreatedDate"]).date()).days)
    lines += ["", "Median cycle of won opportunities (created to `CloseDate`): " +
              ", ".join(f"{k} {median(v)} days ({len(v)})" for k, v in sorted(cyc.items())) + "."]
    FACTS.add("Salesforce: Velmora Automotriz", lines)


# ---------------------------------------------------------------- Odoo 17 (Tornavela)

CATEGORIAS = [
    # name, code, price range CLP, quantity range per line
    ("Rodamientos", "ROD", (4_000, 180_000), (2, 40)),
    ("Transmisión", "TRA", (6_000, 250_000), (1, 20)),
    ("Neumática", "NEU", (8_000, 450_000), (1, 15)),
    ("Hidráulica", "HID", (12_000, 900_000), (1, 10)),
    ("Herramientas eléctricas", "HER", (45_000, 650_000), (1, 6)),
    ("Seguridad industrial", "SEG", (2_500, 95_000), (5, 120)),
    ("Lubricantes", "LUB", (18_000, 260_000), (2, 40)),
    ("Fijaciones", "FIJ", (1_500, 45_000), (2, 60)),
    ("Soldadura", "SOL", (9_000, 420_000), (2, 50)),
    ("Abrasivos", "ABR", (900, 25_000), (10, 300)),
]
NOMBRES_PRODUCTO = {
    "ROD": [f"Rodamiento rígido de bolas {n}-2RS" for n in list(range(6200, 6221)) + list(range(6300, 6317))]
    + [f"Rodamiento de rodillos cónicos {n}" for n in range(30202, 30221)] + [f"Chumacera de pie UCP{n}" for n in range(204, 219)]
    + [f"Rodamiento de rodillos esféricos 222{n:02d} E" for n in range(8, 26)],
    "TRA": [f"Correa en V A-{n}" for n in range(30, 61)] + [f"Correa en V B-{n}" for n in range(40, 71)]
    + [f"Cadena de rodillos ASA {n} (3 m)" for n in (40, 50, 60, 80, 100, 120)] + [f"Piñón simple {n} dientes paso 1/2\"" for n in range(10, 32)],
    "NEU": [f"Cilindro neumático ISO 15552 Ø{d} x {c} mm" for d in (32, 40, 50, 63, 80, 100) for c in (50, 100, 160, 200, 250)]
    + [f"Electroválvula 5/2 {t} 24 V" for t in ("1/8\"", "1/4\"", "3/8\"", "1/2\"")] + [f"Racor rápido recto {d} mm x 1/4\"" for d in range(4, 13)]
    + [f"Manguera de poliuretano {d} mm (rollo 100 m)" for d in range(4, 17)] + [f"Unidad FRL {t} con manómetro" for t in ("1/4\"", "3/8\"", "1/2\"", "3/4\"")]
    + [f"Silenciador de bronce {t}" for t in ("1/8\"", "1/4\"", "3/8\"", "1/2\"", "3/4\"", "1\"")] + [f"Regulador de caudal {d} mm" for d in range(4, 14)]
    + [f"Presostato {b} bar" for b in range(2, 16)],
    "HID": [f"Manguera hidráulica 2SN {d} (metro)" for d in ("1/4\"", "3/8\"", "1/2\"", "5/8\"", "3/4\"", "1\"", "1 1/4\"")]
    + [f"Bomba de engranajes {c} cc/rev" for c in range(4, 42, 2)] + [f"Filtro hidráulico de retorno {m} µm modelo {k}" for m in (10, 25) for k in range(1, 9)]
    + [f"Válvula direccional 4/3 NG{n} {v}" for n in (6, 10) for v in ("24 V", "220 V")]
    + [f"Cilindro hidráulico doble efecto Ø{d} x {c} mm" for d in (40, 50, 63, 80, 100) for c in (200, 300, 500, 800)]
    + [f"Acople hidráulico rápido {t}" for t in ("1/4\"", "3/8\"", "1/2\"", "3/4\"", "1\"")] + [f"Manómetro glicerina 0-{b} bar" for b in (10, 16, 25, 40, 60, 100, 160, 250, 400)],
    "HER": [f"Taladro percutor {w} W" for w in range(550, 1300, 50)] + [f"Esmeril angular 4 1/2\" {w} W" for w in range(700, 1500, 50)]
    + [f"Esmeril angular 7\" {w} W" for w in range(1800, 2700, 100)] + [f"Llave de impacto 1/2\" {nm} Nm" for nm in range(300, 1100, 50)]
    + [f"Sierra circular 7 1/4\" {w} W" for w in range(1200, 2100, 100)] + [f"Atornillador inalámbrico 20 V {ah} Ah" for ah in (1.5, 2, 3, 4, 5, 6)]
    + [f"Rotomartillo SDS Plus {j} J" for j in (2, 2.5, 3, 3.5, 4, 5, 6, 8, 10, 12)] + [f"Tronzadora 14\" {w} W" for w in (2000, 2200, 2400)],
    "SEG": [f"Casco de seguridad clase {c} color {col}" for c in ("A", "B", "E") for col in ("blanco", "amarillo", "azul", "rojo", "verde")]
    + [f"Guante de nitrilo talla {t} (par)" for t in ("7", "8", "9", "10", "11")] + [f"Guante de cuero soldador talla {t} (par)" for t in ("9", "10", "11")]
    + [f"Lente de seguridad {t}" for t in ("claro", "oscuro", "espejado", "antiempañante", "sobrelente")]
    + [f"Arnés de seguridad 4 argollas talla {t}" for t in ("S", "M", "L", "XL")] + [f"Zapato de seguridad dieléctrico talla {n}" for n in range(36, 47)]
    + [f"Protector auditivo tipo fono {db} dB" for db in (21, 23, 25, 27, 30, 32)] + [f"Respirador media cara serie {k}" for k in range(1, 9)]
    + [f"Filtro para respirador {f}" for f in ("P100", "6003", "6006", "2097", "60923", "6001", "6005")]
    + [f"Chaleco reflectante talla {t}" for t in ("S", "M", "L", "XL", "XXL")] + [f"Overol ignífugo talla {t}" for t in ("S", "M", "L", "XL", "XXL")]
    + [f"Cono de seguridad {h} cm" for h in (45, 70, 90)] + [f"Cinta de peligro {m} m" for m in (100, 200, 500)],
    "LUB": [f"Aceite hidráulico ISO VG {v} (balde 20 L)" for v in (22, 32, 46, 68, 100, 150)]
    + [f"Aceite de engranajes ISO VG {v} (balde 20 L)" for v in (100, 150, 220, 320, 460, 680)]
    + [f"Grasa de litio EP{n} (balde {k} kg)" for n in (0, 1, 2, 3) for k in (5, 15, 18)]
    + [f"Aceite de motor {g} (tambor 208 L)" for g in ("15W-40", "10W-30", "5W-30", "20W-50", "SAE 40", "SAE 30")]
    + [f"Aceite de motor {g} (bidón 20 L)" for g in ("15W-40", "10W-30", "5W-30", "20W-50", "SAE 40", "SAE 30")]
    + [f"Grasa de alta temperatura (cartucho {k} g)" for k in (400, 450, 500)] + [f"Lubricante de cadenas (aerosol {k} ml)" for k in (300, 400, 500)]
    + [f"Desengrasante industrial (bidón {k} L)" for k in (5, 10, 20)] + [f"Aceite de compresor ISO VG {v} (bidón 20 L)" for v in (32, 46, 68, 100)]
    + [f"Refrigerante de corte soluble (bidón {k} L)" for k in (5, 20)] + [f"Aceite de transferencia térmica ISO VG {v}" for v in (32, 46)],
    "FIJ": [f"Perno hexagonal grado 8 M{d} x {l} mm (caja 50)" for d in (8, 10, 12, 16, 20, 24) for l in (30, 50, 80, 120)]
    + [f"Tuerca hexagonal grado 8 M{d} (caja 100)" for d in (6, 8, 10, 12, 16, 20, 24)] + [f"Golilla plana M{d} (caja 100)" for d in (6, 8, 10, 12, 16, 20, 24)]
    + [f"Golilla de presión M{d} (caja 100)" for d in (6, 8, 10, 12, 16, 20)] + [f"Anclaje químico M{d} (caja 10)" for d in (10, 12, 16, 20)]
    + [f"Perno de anclaje expansivo {d} (caja 25)" for d in ("3/8\"", "1/2\"", "5/8\"", "3/4\"")]
    + [f"Tornillo autoperforante {d} (caja 500)" for d in ("8x1/2\"", "8x3/4\"", "10x3/4\"", "10x1\"", "12x1\"", "14x1\"")]
    + [f"Varilla roscada M{d} x 1 m" for d in (8, 10, 12, 16, 20, 24)] + [f"Prisionero allen M{d} (caja 100)" for d in (4, 5, 6, 8, 10)],
    "SOL": [f"Electrodo E6011 {d} mm (caja 5 kg)" for d in ("2,4", "3,2", "4,0", "4,8")] + [f"Electrodo E7018 {d} mm (caja 5 kg)" for d in ("2,4", "3,2", "4,0", "4,8")]
    + [f"Electrodo inoxidable E308L {d} mm (caja 2 kg)" for d in ("2,4", "3,2", "4,0")] + [f"Alambre MIG ER70S-6 {d} mm (rollo 15 kg)" for d in ("0,8", "0,9", "1,0", "1,2")]
    + [f"Alambre tubular E71T-1 {d} mm (rollo 15 kg)" for d in ("1,0", "1,2", "1,6")] + [f"Careta fotosensible DIN {n}" for n in ("9-13", "4-13", "5-13", "10-13")]
    + [f"Máquina soldadora inverter {a} A" for a in (140, 160, 180, 200, 250, 315, 400)] + [f"Varilla TIG ER70S-2 {d} mm (tubo 5 kg)" for d in ("1,6", "2,4", "3,2")]
    + [f"Gas argón cilindro {m} m³" for m in (1, 3, 6, 10)] + [f"Antorcha MIG {a} A" for a in (150, 250, 350, 450)],
    "ABR": [f"Disco de corte metal {d} x 1 mm" for d in ("4 1/2\"", "7\"", "9\"", "14\"")] + [f"Disco de corte inox {d} x 1,6 mm" for d in ("4 1/2\"", "7\"", "9\"")]
    + [f"Disco flap grano {g} {d}" for g in (40, 60, 80, 120) for d in ("4 1/2\"", "7\"")] + [f"Disco de desbaste {d} x 6 mm" for d in ("4 1/2\"", "7\"", "9\"")]
    + [f"Lija al agua grano {g} (pliego)" for g in (80, 120, 180, 220, 320, 400, 600, 800, 1000, 1200)]
    + [f"Lija de tela grano {g} (rollo 50 m)" for g in (40, 60, 80, 100, 120, 150)] + [f"Escobilla copa trenzada {d}" for d in ("3\"", "4\"", "5\"", "6\"")]
    + [f"Piedra de esmeril {d} grano {g}" for d in ("6\"", "8\"", "10\"") for g in (36, 60, 80)] + [f"Disco diamantado {d}" for d in ("4 1/2\"", "7\"", "9\"", "14\"")],
}
INDUSTRIAS = [
    # id, name, share of customers, prefixes, discount range (%), category affinity
    (1, "Minería", 0.25, ["Servicios Mineros", "Contratista Minero", "Perforaciones", "Montajes Industriales"], (0, 8), {"ROD": 2, "HID": 2, "SEG": 2, "LUB": 2}),
    (2, "Construcción", 0.20, ["Constructora", "Obras Civiles", "Ingeniería y Construcción", "Edificaciones"], (28, 40), {"HER": 3, "FIJ": 3, "SEG": 2, "ABR": 2, "SOL": 2}),
    (3, "Manufactura", 0.25, ["Maestranza", "Metalúrgica", "Industrias", "Envases"], (0, 8), {"TRA": 2, "NEU": 2, "SOL": 2, "ROD": 1.5}),
    (4, "Agroindustria", 0.12, ["Agrícola", "Frutícola", "Packing", "Agroindustrial"], (0, 8), {"TRA": 2, "ROD": 2, "LUB": 1.5}),
    (5, "Pesca y acuicultura", 0.08, ["Pesquera", "Salmonera", "Cultivos Marinos"], (0, 8), {"HID": 2, "LUB": 2, "SEG": 1.5}),
    (6, "Distribución", 0.10, ["Ferretería", "Distribuidora", "Comercial"], (8, 15), {"FIJ": 2, "ABR": 2, "HER": 2}),
]
INDUSTRY_REGIONS = {1: ["02", "02", "03", "01", "04"], 2: ["13", "13", "05", "08"], 3: ["13", "13", "08", "05", "06"],
                    4: ["06", "07", "16", "05", "04"], 5: ["10", "10", "14", "12", "08"], 6: ["13", "05", "08", "09", "07"]}
LATE_PAYERS = 3
DEAD_SHARE = 0.12
WH_STOCK, LOC_CUSTOMERS, LOC_VENDORS, LOC_INVENTORY = 8, 5, 4, 14


def odoo_partners(rng):
    customers = []
    used = set()
    n = 0
    for ind_id, ind_name, share, prefixes, disc, aff in INDUSTRIAS:
        count = round(260 * share)
        for _ in range(count):
            for _try in range(50):
                name = f"{rng.choice(prefixes)} {rng.choice(ARBOLES)}"
                if rng.random() < 0.5:
                    name += f" {rng.choice(AVES)}"
                if name not in used:
                    break
            used.add(name)
            name += rng.choice([" SpA", " Ltda.", " S.A.", " SpA"])
            n += 1
            customers.append({"id": 100 + n, "name": name, "industry": ind_id, "region": rng.choice(INDUSTRY_REGIONS[ind_id]),
                              "size": math.exp(rng.gauss(0, 0.9)), "disc": disc, "aff": aff,
                              "term": rng.choice([1, 1, 1, 2, 2, 3]), "delay": max(0, rng.gauss(5, 5))})
    vendors = []
    for i in range(30):
        name = f"{rng.choice(['Importadora', 'Representaciones', 'Distribuidora Mayorista', 'Comercial Técnica'])} {ARBOLES[i % len(ARBOLES)]}"
        vendors.append({"id": 500 + i, "name": name + " SpA", "category": CATEGORIAS[i % 10][1]})
    return customers, vendors


def odoo_products(rng):
    products = []
    pid = 0
    for ci, (cname, code, (lo, hi), qrange) in enumerate(CATEGORIAS):
        names = NOMBRES_PRODUCTO[code][:90]
        for j, name in enumerate(names):
            pid += 1
            price = round(math.exp(rng.uniform(math.log(lo), math.log(hi))), -1)
            cost = round(price * rng.uniform(0.62, 0.76), 2)
            products.append({"id": pid, "name": name, "code": f"{code}-{j + 1:04d}", "categ": ci + 2, "cat": code,
                             "price": price, "cost": cost, "qrange": qrange})
    order = list(range(len(products)))
    rng.shuffle(order)
    for rank, idx in enumerate(order):
        products[idx]["rank"] = rank + 1
        products[idx]["weight"] = 1 / (rank + 1) ** 1.05
    # dead products: they stop selling during the window and keep their last purchase
    mids = [p for p in products if 120 <= p["rank"] <= 800]
    for p in rng.sample(mids, 95):
        p["stop"] = date(2025, 5, 1) + timedelta(days=rng.randint(0, 390))
    return products


def build_odoo(rng):
    customers, vendors = odoo_partners(rng)
    products = odoo_products(rng)
    cats = {p["cat"]: [x for x in products if x["cat"] == p["cat"]] for p in products}
    late = sorted([c for c in customers if c["industry"] in (1, 2, 3)], key=lambda c: -c["size"])[:LATE_PAYERS * 3:3]
    late_ids = {c["id"] for c in late}
    for c in customers:
        if c["id"] in late_ids:
            c["delay"] = 9999
        elif rng.random() < 0.10:
            c["delay"] = rng.uniform(15, 40)
    users = [{"id": 2, "name": "Administrador", "login": "admin@tornavela.example.com"}]
    for i in range(8):
        users.append({"id": 6 + i, "name": f"{NOMBRES[(i * 7) % 40]} {APELLIDOS[(i * 11) % 40]}", "login": f"vendedor{i + 1}@tornavela.example.com"})
    for c in customers:
        c["user"] = users[1 + (c["id"] % 8)]["id"]
    total_orders = 3000
    month_w = {ym: SEASON[ym[1]] * month_days(*ym) / calendar.monthrange(*ym)[1] for ym in MONTHS}
    wsum = sum(month_w.values())
    cw = {c["id"]: c["size"] for c in customers}
    cust = {c["id"]: c for c in customers}
    orders, lines = [], []
    for y, m in MONTHS:
        for _ in range(round(total_orders * month_w[(y, m)] / wsum)):
            c = cust[pick(rng, cw)]
            day = rand_day(rng, y, m)
            t = local_dt(rng, day, 8, 19)
            if t.date() > CUTOFF:
                t = local_dt(rng, CUTOFF, 8, 10)
            age = (CUTOFF - t.date()).days
            if age < 20 and rng.random() < 0.3:
                state = rng.choice(["draft", "sent"])
            elif rng.random() < 0.04:
                state = "cancel"
            else:
                state = "sale"
            o = {"id": len(orders) + 1, "cust": c, "t": t, "state": state, "lines": []}
            orders.append(o)
            nlines = max(1, min(8, int(rng.gauss(4, 1.8))))
            chosen = set()
            for _k in range(nlines):
                weights = {}
                for p in products:
                    if p.get("stop") and t.date() >= p["stop"]:
                        continue
                    weights[p["id"]] = p["weight"] * c["aff"].get(p["cat"], 1.0)
                for _try in range(5):
                    pid = pick(rng, weights)
                    if pid not in chosen:
                        break
                if pid in chosen:
                    continue
                chosen.add(pid)
                p = products[pid - 1]
                lo, hi = p["qrange"]
                qty = max(1, round(math.exp(rng.uniform(math.log(lo), math.log(hi))) * (0.6 + 0.4 * c["size"])))
                up = round(p["price"] * (1.04 if y == 2026 else 1.0), 2)
                cost = round(p["cost"] * (1.03 if y == 2026 else 1.0), 2)
                dlo, dhi = c["disc"]
                disc = round(rng.uniform(dlo, dhi), 1) if dhi > 8 or rng.random() < 0.6 else 0.0
                sub = round(qty * up * (1 - disc / 100))
                ln = {"id": len(lines) + 1, "order": o, "p": p, "qty": qty, "price": up, "disc": disc, "sub": sub,
                      "total": round(sub * (1 + IVA)), "cost": cost, "margin": round(sub - cost * qty, 2)}
                o["lines"].append(ln)
                lines.append(ln)
            o["delivery"] = (t + timedelta(days=rng.randint(1, 6), hours=rng.randint(0, 5))) if state == "sale" else None
            if o["delivery"] and o["delivery"].date() > CUTOFF:
                o["delivery"] = None
    orders = [o for o in orders if o["lines"]]
    for i, o in enumerate(orders):
        o["name"] = f"S{i + 1:05d}"
    return customers, vendors, products, users, orders, lines, late


def odoo_stock(rng, products, orders, dead_extra=None):
    """Receipts by policy, deliveries from the orders; returns moves, receipts and final stock per product."""
    deliveries = defaultdict(list)
    for o in orders:
        if o["delivery"]:
            for ln in o["lines"]:
                deliveries[ln["p"]["id"]].append((o["delivery"], ln["qty"], ln))
    first = [date(y, m, 3) for y, m in MONTHS if date(y, m, 3) <= CUTOFF]
    out = {}
    for p in products:
        evs = sorted(deliveries.get(p["id"], []), key=lambda e: (e[0], e[2]["id"]))
        dates = [e[0].date() for e in evs]
        qtys = [e[1] for e in evs]
        recent = sum(q for d, q in zip(dates, qtys) if d > CUTOFF - timedelta(days=90)) / 90

        def demand(a, b):
            known = sum(q for d, q in zip(dates, qtys) if a < d <= b)
            return known + recent * max(0, (b - max(a, CUTOFF)).days)

        cover = rng.uniform(1.1, 1.9) if p["rank"] <= 250 else rng.uniform(1.0, 1.2)
        receipts = []
        on_hand = round(demand(date(2024, 12, 31), date(2025, 2, 15)) * cover)
        initial = on_hand
        stop = p.get("stop")
        extra_day = stop
        ri = 0
        extra_done = False
        for gi, q, ln in evs + [(datetime(CUTOFF.year, CUTOFF.month, CUTOFF.day, 23), 0, None)]:
            while ri < len(first) and first[ri] <= gi.date():
                d = first[ri]
                ri += 1
                if stop and d > stop - timedelta(days=60):
                    continue
                if on_hand < demand(d, d + timedelta(days=30)) * 1.2:
                    want = round(demand(d, d + timedelta(days=75)) * cover) - on_hand
                    if want > 0:
                        receipts.append((d, want))
                        on_hand += want
            if dead_extra and stop and not extra_done and gi.date() >= extra_day:
                receipts.append((extra_day, dead_extra[p["id"]]))
                on_hand += dead_extra[p["id"]]
                extra_done = True
            if ln is None:
                break
            if on_hand < q:
                short = q - on_hand + (max(1, q // 2) if p["rank"] <= 250 else 0)
                receipts.append((gi.date() - timedelta(days=1), short))
                on_hand += short
            on_hand -= q
        if dead_extra and stop and not extra_done:
            receipts.append((extra_day, dead_extra[p["id"]]))
            on_hand += dead_extra[p["id"]]
        out[p["id"]] = {"initial": initial, "receipts": receipts, "deliveries": evs, "final": on_hand}
    return out


def is_dead(s):
    """Stock on hand and no delivery in the 180 days before the cut-off."""
    limit = CUTOFF - timedelta(days=180)
    last = max((d.date() for d, _q, _ln in s["deliveries"]), default=None)
    return s["final"] > 0 and (last is None or last <= limit)


def odoo_facts(customers, products, orders, lines, invoices, stock, late):
    ind_name = {i[0]: i[1] for i in INDUSTRIAS}
    seg = defaultdict(lambda: [0.0, 0.0])
    for ln in lines:
        if ln["order"]["state"] == "sale":
            s = seg[ln["order"]["cust"]["industry"]]
            s[0] += ln["sub"]
            s[1] += ln["margin"]
    value = {pid: s["final"] * products[pid - 1]["cost"] for pid, s in stock.items() if s["final"] > 0}
    total_value = sum(value.values())
    limit = CUTOFF - timedelta(days=180)
    dead = {pid: v for pid, v in value.items() if is_dead(stock[pid])}
    overdue = defaultdict(float)
    for inv in invoices:
        if inv["residual"] > 0 and inv["due"] < CUTOFF:
            overdue[inv["cust"]["name"]] += inv["residual"]
    total_overdue = sum(overdue.values())
    top = sorted(overdue.items(), key=lambda kv: -kv[1])[:3]
    sales = defaultdict(float)
    for ln in lines:
        if ln["order"]["state"] == "sale":
            sales[ln["p"]["id"]] += ln["sub"]
    ranked = sorted(sales.items(), key=lambda kv: -kv[1])
    total_sales = sum(sales.values())
    acc, classes = 0.0, {"A": [0, 0.0], "B": [0, 0.0], "C": [0, 0.0]}
    for pid, v in ranked:
        before = acc / total_sales
        acc += v
        k = "A" if before < 0.80 else "B" if before < 0.95 else "C"
        classes[k][0] += 1
        classes[k][1] += v
    confirmed = [o for o in orders if o["state"] == "sale"]
    lines_out = [
        "Rows per model: see the table above in this section's last part.",
        "",
        f"Confirmed sales (`sale.order.line` with order state `sale`): {clp(total_sales)} over {len(confirmed)} orders.",
        "",
        "Margin by customer industry (`res.partner.industry_id`), sum of `margin` / sum of `price_subtotal`, confirmed lines:",
        "",
        "| Industry | Sales | Margin | Margin % |", "| --- | --- | --- | --- |",
    ] + [f"| {ind_name[k]} | {clp(v[0])} | {clp(v[1])} | {pct(v[1] / v[0])} |" for k, v in sorted(seg.items())]
    lines_out += ["", "ABC by confirmed sales (class A until 80 % of the cumulative sales, B until 95 %, C the rest; a product is A "
                  "when the sales before it are under 80 %): " + ", ".join(f"{k} {v[0]} products {pct(v[1] / total_sales)}" for k, v in classes.items()),
                  f"Products without confirmed sales: {len(products) - len(sales)}."]
    lines_out += ["", f"Stock at the cut-off (`stock.quant` in WH/Stock x `standard_price`): {len(value)} products, value {clp(total_value)}.",
                  f"Dead stock (stock > 0 and no done outgoing `stock.move` after {limit}): {len(dead)} products, "
                  f"value {clp(sum(dead.values()))} = {pct(sum(dead.values()) / total_value)} of the stock value."]
    lines_out += ["", f"Overdue customer invoices at the cut-off (`out_invoice`, posted, `amount_residual` > 0, `invoice_date_due` < {CUTOFF}): "
                  f"{clp(total_overdue)} in {len(overdue)} customers. Top three: " +
                  ", ".join(f"{k} {clp(v)}" for k, v in top) + f"; together {pct(sum(v for _k, v in top) / total_overdue)}."]
    FACTS.add("Odoo 17: Suministros Tornavela", lines_out)


def odoo_records(customers, vendors, products, users, orders, lines, stock, rng):
    recs = defaultdict(list)
    R = esquemas.odoo_row
    recs["res.currency"].append(R("res.currency", {"id": 45, "name": "CLP", "display_name": "CLP", "symbol": "$"}))
    recs["res.country"].append(R("res.country", {"id": 46, "name": "Chile", "display_name": "Chile", "code": "CL"}))
    recs["res.company"].append(R("res.company", {"id": 1, "name": "Suministros Tornavela", "display_name": "Suministros Tornavela", "currency_id": 45}))
    state_id = {}
    for i, (code, name, *_rest) in enumerate(REGIONES):
        state_id[code] = 1170 + i
        recs["res.country.state"].append(R("res.country.state", {"id": 1170 + i, "name": name, "display_name": f"{name} (CL)", "code": code, "country_id": 46}))
    for ind_id, name, *_r in INDUSTRIAS:
        recs["res.partner.industry"].append(R("res.partner.industry", {"id": ind_id, "name": name, "display_name": name, "full_name": name}))
    for u in users:
        recs["res.users"].append(R("res.users", {**u, "display_name": u["name"], "active": True}))
    terms = {1: ("30 días", 30), 2: ("45 días", 45), 3: ("60 días", 60)}
    for tid, (name, _d) in terms.items():
        recs["account.payment.term"].append(R("account.payment.term", {"id": tid, "name": name, "display_name": name}))
    recs["res.partner"].append(R("res.partner", {"id": 1, "name": "Suministros Tornavela", "display_name": "Suministros Tornavela", "is_company": True,
                                                 "customer_rank": 0, "supplier_rank": 0, "country_id": 46, "active": True,
                                                 "create_date": "2023-01-02 12:00:00"}))
    for c in customers:
        recs["res.partner"].append(R("res.partner", {
            "id": c["id"], "name": c["name"], "display_name": c["name"], "is_company": True, "customer_rank": 1, "supplier_rank": 0,
            "industry_id": c["industry"], "state_id": state_id[c["region"]], "city": REG[c["region"]][4], "country_id": 46,
            "vat": f"7{c['id']:07d}-{c['id'] % 10}", "user_id": c["user"], "property_payment_term_id": c["term"], "active": True,
            "create_date": odoo_dt(datetime(2023, 1, 2, 12) + timedelta(days=c["id"]))}))
    for v in vendors:
        recs["res.partner"].append(R("res.partner", {
            "id": v["id"], "name": v["name"], "display_name": v["name"], "is_company": True, "customer_rank": 0, "supplier_rank": 1,
            "state_id": state_id["13"], "city": "Santiago", "country_id": 46, "vat": f"9{v['id']:07d}-{v['id'] % 10}", "active": True,
            "create_date": "2023-01-02 12:00:00"}))
    recs["product.category"].append(R("product.category", {"id": 1, "name": "Todos", "display_name": "Todos", "complete_name": "Todos"}))
    for ci, (cname, *_r) in enumerate(CATEGORIAS):
        recs["product.category"].append(R("product.category", {"id": ci + 2, "name": cname, "display_name": f"Todos / {cname}",
                                                               "complete_name": f"Todos / {cname}", "parent_id": 1}))
    for p in products:
        disp = f"[{p['code']}] {p['name']}"
        recs["product.template"].append(R("product.template", {
            "id": p["id"], "name": p["name"], "display_name": disp, "default_code": p["code"], "categ_id": p["categ"],
            "list_price": p["price"], "standard_price": p["cost"], "type": "product", "detailed_type": "product",
            "sale_ok": True, "purchase_ok": True, "active": True}))
        recs["product.product"].append(R("product.product", {
            "id": p["id"], "display_name": disp, "default_code": p["code"], "product_tmpl_id": p["id"], "categ_id": p["categ"],
            "lst_price": p["price"], "standard_price": p["cost"], "active": True}))
    for lid, name, complete, usage in [(1, "Virtual Locations", "Virtual Locations", "view"), (2, "Partners", "Partners", "view"),
                                       (LOC_VENDORS, "Vendors", "Partners/Vendors", "supplier"), (LOC_CUSTOMERS, "Customers", "Partners/Customers", "customer"),
                                       (7, "WH", "WH", "view"), (WH_STOCK, "Stock", "WH/Stock", "internal"),
                                       (LOC_INVENTORY, "Inventory adjustment", "Virtual Locations/Inventory adjustment", "inventory")]:
        recs["stock.location"].append(R("stock.location", {"id": lid, "name": name, "display_name": complete, "complete_name": complete, "usage": usage}))
    return recs, terms, state_id


def build_odoo_all(rng):
    customers, vendors, products, users, orders, lines, late = build_odoo(rng)
    first_pass = odoo_stock(random.Random(SEED + 41), products, orders)
    v0 = sum(s["final"] * products[pid - 1]["cost"] for pid, s in first_pass.items() if s["final"] > 0)
    d0 = sum(s["final"] * products[pid - 1]["cost"] for pid, s in first_pass.items() if is_dead(s))
    dead = [p for p in products if p.get("stop")]
    target = max(0.0, (DEAD_SHARE * v0 - d0) / (1 - DEAD_SHARE))
    w = {p["id"]: rng.uniform(0.5, 1.5) for p in dead}
    wsum = sum(w.values())
    dead_extra = {p["id"]: max(1, round(target * w[p["id"]] / wsum / p["cost"])) for p in dead}
    stock = odoo_stock(random.Random(SEED + 41), products, orders, dead_extra)
    recs, terms, _state = odoo_records(customers, vendors, products, users, orders, lines, stock, rng)
    R = esquemas.odoo_row
    vendor_of = {}
    for p in products:
        vs = [v for v in vendors if v["category"] == p["cat"]]
        vendor_of[p["id"]] = vs[p["id"] % len(vs)]
    # sales
    for o in orders:
        c = o["cust"]
        untaxed = sum(ln["sub"] for ln in o["lines"])
        margin = sum(ln["margin"] for ln in o["lines"])
        delivered = o["delivery"] is not None
        o["untaxed"], o["tax"] = untaxed, round(untaxed * IVA)
        recs["sale.order"].append(R("sale.order", {
            "id": o["id"], "name": o["name"], "display_name": o["name"], "partner_id": c["id"], "date_order": odoo_dt(o["t"]),
            "state": o["state"], "amount_untaxed": untaxed, "amount_tax": o["tax"], "amount_total": untaxed + o["tax"],
            "currency_id": 45, "user_id": c["user"],
            "invoice_status": "invoiced" if delivered else "to invoice" if o["state"] == "sale" else "no",
            "margin": round(margin, 2), "margin_percent": round(margin / untaxed, 4) if untaxed else 0,
            "commitment_date": odoo_dt(o["t"] + timedelta(days=5)), "payment_term_id": c["term"], "company_id": 1,
            "locked": o["state"] == "sale" and delivered}))
        for ln in o["lines"]:
            dq = ln["qty"] if delivered else 0
            recs["sale.order.line"].append(R("sale.order.line", {
                "id": ln["id"], "order_id": o["id"], "product_id": ln["p"]["id"], "name": f"[{ln['p']['code']}] {ln['p']['name']}",
                "product_uom_qty": ln["qty"], "qty_delivered": dq, "qty_invoiced": dq, "price_unit": ln["price"],
                "discount": ln["disc"], "price_subtotal": ln["sub"], "price_total": ln["total"], "purchase_price": ln["cost"],
                "margin": ln["margin"], "margin_percent": round(ln["margin"] / ln["sub"], 4) if ln["sub"] else 0,
                "order_partner_id": c["id"], "salesman_id": c["user"], "state": o["state"], "currency_id": 45,
                "create_date": odoo_dt(o["t"])}))
    # customer invoices
    invoices = []
    inv_orders = sorted([o for o in orders if o["delivery"]], key=lambda o: (o["delivery"], o["id"]))
    seq = defaultdict(int)
    for o in inv_orders:
        c = o["cust"]
        d = o["delivery"].date()
        seq[d.year] += 1
        due = d + timedelta(days=terms[c["term"]][1])
        total = o["untaxed"] + o["tax"]
        if c["delay"] >= 9999:
            delay = rng.randint(90, 260) if d < date(2025, 10, 1) else None
        else:
            delay = round(rng.gauss(c["delay"], 6))
        paid = due + timedelta(days=delay) if delay is not None else None
        if paid and paid < d:
            paid = d
        residual, state = 0, "paid"
        if paid is None or paid > CUTOFF:
            if due < CUTOFF and rng.random() < 0.15:
                residual, state = round(total * rng.uniform(0.3, 0.8)), "partial"
            else:
                residual, state = total, "not_paid"
        inv = {"id": len(invoices) + 1, "name": f"INV/{d.year}/{seq[d.year]:05d}", "cust": c, "date": d, "due": due,
               "total": total, "residual": residual, "state": state, "order": o}
        invoices.append(inv)
        recs["account.move"].append(R("account.move", {
            "id": inv["id"], "name": inv["name"], "display_name": inv["name"], "move_type": "out_invoice", "partner_id": c["id"],
            "commercial_partner_id": c["id"], "invoice_date": iso(d), "invoice_date_due": iso(due), "date": iso(d),
            "amount_untaxed": o["untaxed"], "amount_tax": o["tax"], "amount_total": total, "amount_residual": residual,
            "amount_total_signed": total, "amount_residual_signed": residual, "payment_state": state, "state": "posted",
            "currency_id": 45, "invoice_origin": o["name"], "invoice_user_id": c["user"], "ref": f"OC {o['id'] * 7 % 100000:05d}",
            "invoice_payment_term_id": c["term"]}))
    # stock moves, purchases and quants
    moves = []
    po_groups = defaultdict(list)
    for p in products:
        s = stock[p["id"]]
        if s["initial"] > 0:
            moves.append({"product": p, "t": datetime(2024, 12, 31, 22), "qty": s["initial"], "src": LOC_INVENTORY, "dst": WH_STOCK,
                          "code": None, "origin": "Inventario inicial", "ref": "INV/2024/INICIAL", "price": p["cost"]})
        for d, q in s["receipts"]:
            po_groups[(d, vendor_of[p["id"]]["id"])].append((p, q))
        for t, q, ln in s["deliveries"]:
            moves.append({"product": p, "t": t, "qty": q, "src": WH_STOCK, "dst": LOC_CUSTOMERS, "code": "outgoing",
                          "origin": ln["order"]["name"], "ref": None, "price": p["cost"], "sale_line": ln["id"]})
    po_id = 0
    pol_id = 0
    bills = []
    for (d, vid), items in sorted(po_groups.items(), key=lambda kv: (kv[0][0], kv[0][1])):
        po_id += 1
        name = f"P{po_id:05d}"
        lead = rng.randint(8, 25)
        ordered = datetime(d.year, d.month, d.day, 14) - timedelta(days=lead)
        untaxed = 0
        for p, q in items:
            pol_id += 1
            sub = round(q * p["cost"])
            untaxed += sub
            recs["purchase.order.line"].append(R("purchase.order.line", {
                "id": pol_id, "order_id": po_id, "product_id": p["id"], "name": f"[{p['code']}] {p['name']}", "product_qty": q,
                "qty_received": q, "qty_invoiced": q, "price_unit": p["cost"], "price_subtotal": sub,
                "date_planned": odoo_dt(datetime(d.year, d.month, d.day, 15)), "partner_id": vid, "state": "purchase"}))
            moves.append({"product": p, "t": datetime(d.year, d.month, d.day, 15, 30), "qty": q, "src": LOC_VENDORS, "dst": WH_STOCK,
                          "code": "incoming", "origin": name, "ref": None, "price": p["cost"], "purchase_line": pol_id})
        recs["purchase.order"].append(R("purchase.order", {
            "id": po_id, "name": name, "display_name": name, "partner_id": vid, "date_order": odoo_dt(ordered),
            "date_approve": odoo_dt(ordered + timedelta(hours=20)), "date_planned": odoo_dt(datetime(d.year, d.month, d.day, 15)),
            "state": "purchase", "amount_untaxed": untaxed, "amount_total": round(untaxed * (1 + IVA)), "currency_id": 45, "user_id": 2}))
        bills.append((d, vid, untaxed, name))
    seqb = defaultdict(int)
    for d, vid, untaxed, origin in bills:
        seqb[d.year] += 1
        total = round(untaxed * (1 + IVA))
        due = d + timedelta(days=30)
        paid = due + timedelta(days=rng.randint(-2, 8))
        open_ = paid > CUTOFF
        name = f"BILL/{d.year}/{seqb[d.year]:05d}"
        recs["account.move"].append(R("account.move", {
            "id": 100000 + len(recs["account.move"]), "name": name, "display_name": name, "move_type": "in_invoice", "partner_id": vid,
            "commercial_partner_id": vid, "invoice_date": iso(d), "invoice_date_due": iso(due), "date": iso(d),
            "amount_untaxed": untaxed, "amount_tax": total - untaxed, "amount_total": total, "amount_residual": total if open_ else 0,
            "amount_total_signed": -total, "amount_residual_signed": -total if open_ else 0,
            "payment_state": "not_paid" if open_ else "paid", "state": "posted", "currency_id": 45, "invoice_origin": origin,
            "invoice_user_id": 2, "ref": f"FV-{seqb[d.year]:05d}", "invoice_payment_term_id": 1}))
    moves.sort(key=lambda mv: (mv["t"], mv["product"]["id"]))
    out_n = in_n = 0
    usage = {LOC_INVENTORY: "inventory", WH_STOCK: "internal", LOC_CUSTOMERS: "customer", LOC_VENDORS: "supplier"}
    for i, mv in enumerate(moves):
        if mv["code"] == "outgoing":
            out_n += 1
            ref = f"WH/OUT/{out_n:05d}"
        elif mv["code"] == "incoming":
            in_n += 1
            ref = f"WH/IN/{in_n:05d}"
        else:
            ref = mv["ref"]
        recs["stock.move"].append(R("stock.move", {
            "id": i + 1, "product_id": mv["product"]["id"], "date": odoo_dt(mv["t"]), "state": "done", "product_uom_qty": mv["qty"],
            "quantity": mv["qty"], "location_id": mv["src"], "location_dest_id": mv["dst"], "picking_code": mv["code"],
            "location_usage": usage[mv["src"]], "location_dest_usage": usage[mv["dst"]], "origin": mv["origin"], "reference": ref,
            "price_unit": mv["price"], "sale_line_id": mv.get("sale_line"), "purchase_line_id": mv.get("purchase_line"), "company_id": 1}))
    qid = 0
    for p in products:
        s = stock[p["id"]]
        if s["final"] > 0:
            qid += 1
            last_in = max([datetime(d.year, d.month, d.day, 15, 30) for d, _q in s["receipts"]] + [datetime(2024, 12, 31, 22)])
            recs["stock.quant"].append(R("stock.quant", {
                "id": qid, "product_id": p["id"], "location_id": WH_STOCK, "quantity": s["final"], "reserved_quantity": 0,
                "in_date": odoo_dt(last_in), "company_id": 1}))
    write_json(DATOS / "odoo" / "schema.json", esquemas.odoo_schema())
    for model, rows in recs.items():
        write_jsonl(DATOS / "odoo" / f"{model}.jsonl", rows)
    odoo_facts(customers, products, orders, lines, invoices, stock, late)
    FACTS.sections[-1][1].extend(["", "Rows per model:", "", "| Model | Rows |", "| --- | --- |"] +
                                 [f"| `{k}` | {len(v)} |" for k, v in sorted(recs.items())])
    return {"customers": customers, "products": products, "orders": orders, "lines": lines, "invoices": invoices,
            "stock": stock, "recs": recs}


# ---------------------------------------------------------------- expected values of the recipes

RECETAS = MOCKS.parent / "recetas"


def write_expected(recipe, tables, values):
    """pruebas/esperado.json of a recipe folder that has its receta.json; values use the default parameters."""
    folder = RECETAS / recipe
    if not (folder / "receta.json").exists():
        return
    dump = lambda v: json.dumps(v, ensure_ascii=False)
    lines = ["{", '  "tables": {']
    lines += [f'    {dump(name)}: {{"rows": {rows}}}' + ("," if i < len(tables) - 1 else "") for i, (name, rows) in enumerate(tables.items())]
    lines += ["  },", '  "values": [']
    lines += ["    " + dump(v) + ("," if i < len(values) - 1 else "") for i, v in enumerate(values)]
    lines += ["  ]", "}", ""]
    (folder / "pruebas").mkdir(exist_ok=True)
    (folder / "pruebas" / "esperado.json").write_text("\n".join(lines), encoding="utf-8")


def value(title, sql, expected, tolerance=None):
    v = {"title": title, "sql": sql, "expected": expected}
    if tolerance is not None:
        v["tolerance"] = tolerance
    return v


def expected_pedido_a_cobro(sap):
    orders, ar, deliveries = sap["orders"], sap["ar"], sap["deliveries"]
    retention = 3
    otif = defaultdict(lambda: [0, 0])
    for o in orders:
        if o["requested"] < CUTOFF:
            g = otif[(o["plant"], quarter(o["requested"]))]
            g[0] += otif_by_order(o)
            g[1] += 1
    last_q = quarter(CUTOFF)
    ok, n = otif[("1200", last_q)]
    q_ok = sum(v[0] for (_p, q), v in otif.items() if q == last_q)
    q_n = sum(v[1] for (_p, q), v in otif.items() if q == last_q)
    held = [o for o in orders if o["credit"] == "B" and (CUTOFF - o["created"]).days > retention]
    open_ar = [a for a in ar if a["posted"] <= CUTOFF and (a["paid"] is None or a["paid"] > CUTOFF)]
    billed_90 = sum(a["amount"] for a in ar if CUTOFF - timedelta(days=89) <= a["posted"] <= CUTOFF)
    released = [(o["deliveries"][0]["created"] - o["created"]).days for o in orders
                if o["credit"] == "D" and o["deliveries"] and o["created"].year == 2026]
    nov = [o for o in orders if (o["created"].year, o["created"].month) == (2026, 11)]
    months = lambda ds: {(d.year, d.month) for d in ds}
    ar_months = {("RV",) + m for m in months(a["posted"] for a in ar)} | {("DZ",) + m for m in months(a["paid"] for a in ar if a["paid"])}
    totals = len(months(o["created"] for o in orders)) + len(months(d["created"] for d in deliveries)) + len(ar_months) + 3
    month_ends = len([1 for y, m in MONTHS if month_end(y, m) < CUTOFF]) + 1
    write_expected("sap-pedido-a-cobro", {
        "pc_pedidos": len(orders),
        "pc_otif_planta": len(otif),
        "pc_cartera": len(open_ar),
        "pc_dso_mes": month_ends,
        "pc_totales": totals,
    }, [
        value("OTIF de la planta 1200 en 2026-T4 (%)", "select otif_pct from pc_otif_planta where planta = '1200' and trimestre = '2026-T4'",
              round(100 * ok / n, 1), 0.05),
        value("OTIF de todas las plantas en 2026-T4 (%)", "select round(100.0 * sum(pedidos_otif) / sum(pedidos), 1) from pc_otif_planta where trimestre = '2026-T4'",
              round(100 * q_ok / q_n, 1), 0.05),
        value("Pedidos retenidos por crédito más de 3 días", "select count(*) from pc_pedidos where retencion_critica", len(held)),
        value("Monto neto retenido más de 3 días", "select sum(monto_neto) from pc_pedidos where retencion_critica", money(sum(o["net"] for o in held)), 1),
        value("Cartera abierta al corte", "select sum(monto) from pc_cartera", money(sum(a["amount"] for a in open_ar)), 1),
        value("Cartera vencida a más de 90 días al corte", "select sum(monto) from pc_cartera where dias_vencido > 90",
              money(sum(a["amount"] for a in open_ar if (CUTOFF - a["due"]).days > 90)), 1),
        value("DSO al corte (días)", "select dso from pc_dso_mes order by fecha desc limit 1",
              round(sum(a["amount"] for a in open_ar) / billed_90 * 90, 1), 0.05),
        value("Días a la primera entrega de los pedidos liberados por crédito en 2026",
              "select round(avg(dias_a_primera_entrega), 2) from pc_pedidos where estado_credito = 'D' and year(creado) = 2026",
              round(sum(released) / len(released), 2), 0.005),
        value("Pedidos leídos de noviembre de 2026", "select filas from pc_totales where fuente = 'Pedidos de venta' and mes = date '2026-11-01'", len(nov)),
        value("Monto neto de los pedidos de noviembre de 2026", "select total from pc_totales where fuente = 'Pedidos de venta' and mes = date '2026-11-01'",
              money(sum(o["net"] for o in nov)), 1),
    ])


def expected_capital_de_trabajo(sap):
    pur, sets, lots_left = sap["pur"], sap["sets"], sap["lots_left"]
    since, old_days, short_days = date(2025, 1, 1), 120, 10
    wc = WorkingCapital(sap["bills"], sap["ar"], pur, sap["receipts"], sap["consumed"])
    month_ends = [month_end(y, m) for y, m in MONTHS if month_end(y, m) < CUTOFF]
    cut = wc.at(CUTOFF)
    before = wc.at(CUTOFF.replace(year=CUTOFF.year - 1))
    capital = lambda r: r[1] + r[3] - r[4]
    ccc = lambda r: round(r[6], 1) + round(r[7], 1) - round(r[8], 1)

    layers = []  # (plant, material, batch, received, quantity, unit cost)
    for (plant, mc), lots in lots_left.items():
        layers += [(plant, mc, b, d, q, MAT[mc].cost) for b, d, q in lots if q > 0]
    part_grs = defaultdict(lambda: defaultdict(int))
    for p in pur["pos"]:
        if p["kind"] == "part" and p["gr"]:
            for it in p["items"]:
                part_grs[(p["plant"], it["material"])][p["gr"]] += it["qty"]
    for (code, plant), left in pur["part_stock"].items():
        for d in sorted(part_grs[(plant, code)], reverse=True):
            if left <= 0:
                break
            q = min(left, part_grs[(plant, code)][d])
            layers.append((plant, code, "", d, q, pur["part_price"][(code, plant)]))
            left -= q
    stock_pairs = {(p, m) for p, m, *_r in layers}
    old = [l for l in layers if (CUTOFF - l[3]).days > old_days]
    issued = defaultdict(int)
    for dl, _di, _b, q, mat in sap["consumed"]:
        if CUTOFF - timedelta(days=89) <= dl["gi"] <= CUTOFF:
            issued[(dl["order"]["plant"], mat.code)] += q
    cie = sum(l[4] for l in layers if l[:2] == ("1100", "MIR-CIE-01"))

    open_ar = [a for a in sap["ar"] if a["posted"] <= CUTOFF and a["paid"] is None]
    open_ap = [a for a in pur["ap"] if a["posted"] <= CUTOFF and a["paid"] is None]
    terms = defaultdict(lambda: [0, 0])
    for a in pur["ap"]:
        if a["posted"] >= since:
            t = terms[(a["vendor"], quarter(a["posted"]))]
            t[0] += (a["due"] - a["posted"]).days * a["amount"]
            t[1] += a["amount"]
    last_q, year_q = quarter(CUTOFF), quarter(CUTOFF.replace(year=CUTOFF.year - 1))
    shortened = [v for v, q in terms if q == last_q and (v, year_q) in terms
                 and round(terms[(v, q)][0] / terms[(v, q)][1], 1) - round(terms[(v, year_q)][0] / terms[(v, year_q)][1], 1) <= -short_days]

    read = [r for r in sets[("API_OPLACCTGDOCITEMCUBE_SRV", "A_OperationalAcctgDocItemCube")]
            if r["FinancialAccountType"] in ("D", "K")
            and (r["PostingDate"] >= since.isoformat() or not r["IsCleared"] or (r["ClearingDate"] or "") >= since.isoformat())]
    headers = sets[("API_MATERIAL_DOCUMENT_SRV", "A_MaterialDocumentHeader")]
    posted = {(h["MaterialDocumentYear"], h["MaterialDocument"]): h["PostingDate"][:7] for h in headers}
    totals = (len({(r["FinancialAccountType"], r["AccountingDocumentType"], r["PostingDate"][:7]) for r in read}) +
              len({h["PostingDate"][:7] for h in headers}) +
              len({(i["GoodsMovementType"], posted[(i["MaterialDocumentYear"], i["MaterialDocument"])])
                   for i in sets[("API_MATERIAL_DOCUMENT_SRV", "A_MaterialDocumentItem")]}) + 4)

    write_expected("diagnostico-capital-de-trabajo", {
        "ct_indicadores": len(month_ends) + 1,
        "ct_variacion": 4,
        "ct_stock_lotes": len(layers),
        "ct_stock_material": len(stock_pairs),
        "ct_cobrar": len({a["cust"].number for a in open_ar}),
        "ct_pagar": len(open_ap),
        "ct_plazos": len(terms),
        "ct_totales": totals,
    }, [
        value("DSO al corte (días)", "select dso from ct_indicadores where es_corte", round(cut[6], 1), 0.05),
        value("DIO al corte (días)", "select dio from ct_indicadores where es_corte", round(cut[7], 1), 0.05),
        value("DPO al corte (días)", "select dpo from ct_indicadores where es_corte", round(cut[8], 1), 0.05),
        value("Ciclo de caja al corte (días)", "select ccc from ct_indicadores where es_corte", round(ccc(cut), 1), 0.05),
        value("Ciclo de caja al 30 de abril de 2025 (días)", "select ccc from ct_indicadores where fecha = date '2025-04-30'",
              round(ccc(wc.at(date(2025, 4, 30))), 1), 0.05),
        value("DIO al 30 de noviembre de 2026 (días)", "select dio from ct_indicadores where fecha = date '2026-11-30'",
              round(wc.at(date(2026, 11, 30))[7], 1), 0.05),
        value("Stock al corte", "select inventario from ct_indicadores where es_corte", money(cut[3]), 1),
        value("Stock al corte, suma de las entradas", "select sum(valor) from ct_stock_lotes", money(sum(l[4] * l[5] for l in layers)), 1),
        value("Vehículos en stock al corte", "select sum(cantidad) from ct_stock_lotes where lote is not null",
              sum(q for ls in lots_left.values() for _b, _d, q in ls)),
        value("Stock con más de 120 días", "select sum(valor) from ct_stock_lotes where antiguo", money(sum(l[4] * l[5] for l in old)), 1),
        value("Centros y materiales con stock de más de 120 días", "select count(*) from ct_stock_material where stock_antiguo",
              len({l[:2] for l in old})),
        value("Cobertura de MIR-CIE-01 en el centro 1100 (días)",
              "select cobertura_dias from ct_stock_material where centro = '1100' and material = 'MIR-CIE-01'",
              round(cie / (issued[("1100", "MIR-CIE-01")] / 90)), 0.5),
        value("Cuentas por cobrar al corte", "select sum(saldo) from ct_cobrar", money(sum(a["amount"] for a in open_ar)), 1),
        value("Cuentas por cobrar vencidas hace más de 90 días", "select sum(vencido_mas_90) from ct_cobrar",
              money(sum(a["amount"] for a in open_ar if (CUTOFF - a["due"]).days > 90)), 1),
        value("Cuentas por pagar al corte", "select sum(saldo) from ct_pagar", money(sum(a["amount"] for a in open_ap)), 1),
        value("Caja usada en 12 meses", "select uso_de_caja from ct_variacion where componente = 'Total'", money(capital(cut) - capital(before)), 1),
        value("Caja usada por el inventario en 12 meses", "select uso_de_caja from ct_variacion where componente = 'Inventario'",
              money(cut[3] - before[3]), 1),
        value("Proveedores con plazo acortado", "select count(*) from ct_plazos where trimestre_actual and plazo_acortado", len(shortened)),
        value("Plazo de Orvik Motor Works en 2026-T4 (días)", "select plazo_dias from ct_plazos where proveedor = '2000001' and trimestre = '2026-T4'",
              round(terms[("2000001", "2026-T4")][0] / terms[("2000001", "2026-T4")][1], 1), 0.05),
    ])


def expected_abastecimiento(sap):
    pos, sets = sap["pur"]["pos"], sap["sets"]
    since, class_a, late_pct, rise = "2024-07-01", 80, 50, 0.05
    half = lambda d: f"{d.year}-S{1 if d.month <= 6 else 2}"

    invoiced = [p for p in pos if "inv" in p]
    spend = defaultdict(float)
    for p in invoiced:
        spend[p["vendor"]] += p["net"]
    total = sum(spend.values())
    ranked = sorted(spend.items(), key=lambda kv: (-kv[1], kv[0]))
    shares, cum = {}, 0.0
    for num, s in ranked:
        shares[num] = (100 * s / total, 100 * (cum + s) / total)
        cum += s
    parts = defaultdict(float)
    for p in invoiced:
        if p["pgroup"] == "R01":
            parts[p["vendor"]] += p["net"]

    before = [p for p in invoiced if p["inv_date"] < p["created"]]
    recent = defaultdict(lambda: [0, 0])
    for p in invoiced:
        if p["inv_post"] > CUTOFF.replace(year=CUTOFF.year - 1):
            recent[p["vendor"]][0] += p["inv_date"] < p["created"]
            recent[p["vendor"]][1] += 1

    received = [p for p in pos if p["gr"]]
    late = defaultdict(lambda: [0, 0, 0])
    for p in received:
        d = (p["gr"] - p["planned"]).days
        for _it in p["items"]:
            c = late[(p["vendor"], half(p["gr"]))]
            c[1] += 1
            if d > 0:
                c[0] += 1
                c[2] += d
    taruka = late[(LATE_SUPPLIER, "2026-S2")]
    over = [v for (v, h), (k, n, _d) in late.items() if h == half(CUTOFF) and 100 * k / n >= late_pct]
    t1200 = [(p["gr"] - p["planned"]).days for p in received
             if p["vendor"] == LATE_SUPPLIER and p["plant"] == "1200" and p["gr"] >= date(2026, 7, 1)]
    pending = [p for p in pos if p["kind"] != "service" and not p["gr"]]

    hist = defaultdict(list)
    for p in pos:
        for it in p["items"]:
            if it["material"]:
                hist[(it["material"], p["plant"])].append((p["created"], p["number"], it["item"], it["price"], it["qty"], p["vendor"]))
    compared = []
    for rows in hist.values():
        rows.sort()
        compared += [(cur[5], cur[0].year, cur[3] > prev[3] * (1 + rise), (cur[3] - prev[3]) * cur[4]) for prev, cur in zip(rows, rows[1:])]
    lenga = [c for c in compared if c[0] == PRICE_RAISER and c[1] == 2026]

    po_month = {r["PurchaseOrder"]: r["PurchaseOrderDate"][:7] for r in sets[("API_PURCHASEORDER_PROCESS_SRV", "A_PurchaseOrder")]
                if r["CompanyCode"] == SALES_ORG and r["PurchaseOrderDate"] >= since}
    gr_month = {(r["MaterialDocumentYear"], r["MaterialDocument"]): r["PostingDate"][:7]
                for r in sets[("API_MATERIAL_DOCUMENT_SRV", "A_MaterialDocumentHeader")] if r["GoodsMovementCode"] == "01" and r["PostingDate"] >= since}
    inv_rows = [r for r in sets[("API_SUPPLIERINVOICE_PROCESS_SRV", "A_SupplierInvoice")] if r["CompanyCode"] == SALES_ORG and r["PostingDate"] >= since]
    inv_month = {(r["SupplierInvoice"], r["FiscalYear"]): r["PostingDate"][:7] for r in inv_rows}
    totals = (len(set(po_month.values())) +
              len({po_month.get(r["PurchaseOrder"]) for r in sets[("API_PURCHASEORDER_PROCESS_SRV", "A_PurchaseOrderItem")]}) +
              len({r["ScheduleLineDeliveryDate"][:7] for r in sets[("API_PURCHASEORDER_PROCESS_SRV", "A_PurchaseOrderScheduleLine")]}) +
              len(set(gr_month.values())) +
              len({gr_month.get((r["MaterialDocumentYear"], r["MaterialDocument"]))
                   for r in sets[("API_MATERIAL_DOCUMENT_SRV", "A_MaterialDocumentItem")] if r["GoodsMovementType"] == "101"}) +
              len(set(inv_month.values())) +
              len({inv_month.get((r["SupplierInvoice"], r["FiscalYear"])) for r in sets[("API_SUPPLIERINVOICE_PROCESS_SRV", "A_SuplrInvcItemPurOrdRef")]}) + 1)
    nov = [r for r in inv_rows if r["PostingDate"][:7] == "2026-11"]

    write_expected("sap-abastecimiento", {
        "ab_gasto_proveedor": len(spend),
        "ab_gasto_anual": len({(p["vendor"], p["pgroup"], p["inv_post"].year) for p in invoiced}),
        "ab_entregas": sum(len(p["items"]) for p in received),
        "ab_atrasos": len(late),
        "ab_pendientes": sum(len(p["items"]) for p in pending),
        "ab_facturas": len(invoiced),
        "ab_precios": len(compared),
        "ab_totales": totals,
    }, [
        value("Participación de Orvik Motor Works en el gasto (%)", "select participacion from ab_gasto_proveedor where proveedor = '2000001'",
              round(shares["2000001"][0], 1), 0.05),
        value("Participación acumulada de los 4 proveedores de mayor gasto (%)", "select participacion_acumulada from ab_gasto_proveedor where puesto = 4",
              round(shares[ranked[3][0]][1], 1), 0.05),
        value("Proveedores clase A", "select count(*) from ab_gasto_proveedor where clase = 'A'",
              sum(1 for a, c in shares.values() if c - a < class_a)),
        value("Gasto neto de Taruka Industrial en 2026", "select sum(gasto_neto) from ab_gasto_anual where proveedor = '2000002' and anio = 2026",
              money(sum(p["net"] for p in invoiced if p["vendor"] == "2000002" and p["inv_post"].year == 2026)), 1),
        value("Parte de Distribuidora Repuestos Lenga en el gasto del grupo R01 (%)",
              "select round(100 * sum(gasto_neto) filter (where proveedor = '2000201') / sum(gasto_neto), 1) from ab_gasto_anual where grupo_compras = 'R01'",
              round(100 * parts[PRICE_RAISER] / sum(parts.values()), 1), 0.05),
        value("Facturas con fecha anterior a su pedido", "select count(*) from ab_facturas where antes_del_pedido", len(before)),
        value("Monto con IVA de las facturas con fecha anterior a su pedido", "select sum(monto_bruto) from ab_facturas where antes_del_pedido",
              money(sum(p["gross"] for p in before)), 1),
        value("Facturas de Agencia de Aduanas Rara con fecha anterior a su pedido",
              "select count(*) from ab_facturas where proveedor = '2000102' and antes_del_pedido", sum(1 for p in before if p["vendor"] == "2000102")),
        value("Facturas con fecha anterior a su pedido en los 12 meses al corte",
              "select count(*) from ab_facturas where ultimos_12_meses and antes_del_pedido", sum(k for k, _n in recent.values())),
        value("Proveedores sobre los umbrales de facturas anteriores al pedido",
              "select count(*) from (select proveedor from ab_facturas where ultimos_12_meses group by proveedor "
              "having count(*) filter (where antes_del_pedido) >= 3 and 100.0 * count(*) filter (where antes_del_pedido) / count(*) >= 20)",
              sum(1 for k, n in recent.values() if k >= 3 and 100 * k / n >= 20)),
        value("Posiciones de Taruka Industrial atrasadas en 2026-S2 (%)",
              "select pct_atrasadas from ab_atrasos where proveedor = '2000002' and semestre = '2026-S2'", round(100 * taruka[0] / taruka[1], 1), 0.05),
        value("Días de atraso promedio de Taruka Industrial en 2026-S2",
              "select dias_atraso_promedio from ab_atrasos where proveedor = '2000002' and semestre = '2026-S2'", round(taruka[2] / taruka[0], 1), 0.05),
        value("Posiciones de Orvik Motor Works atrasadas en 2025-S2 (%)",
              "select pct_atrasadas from ab_atrasos where proveedor = '2000001' and semestre = '2025-S2'",
              round(100 * late[("2000001", "2025-S2")][0] / late[("2000001", "2025-S2")][1], 1), 0.05),
        value("Días de atraso por entrada de Taruka Industrial en el centro 1200 desde julio de 2026",
              "select round(avg(dias_atraso), 1) from (select distinct documento_entrada, dias_atraso from ab_entregas "
              "where proveedor = '2000002' and centro = '1200' and fecha_entrada >= date '2026-07-01')",
              round(sum(t1200) / len(t1200), 1), 0.05),
        value("Proveedores sobre el umbral de atraso en el semestre del corte", "select count(*) from ab_atrasos where semestre_actual and sobre_umbral",
              len(over)),
        value("Pedidos pendientes de entrega al corte", "select count(distinct pedido) from ab_pendientes", len(pending)),
        value("Posiciones de Distribuidora Repuestos Lenga con alza en 2026",
              "select count(*) from ab_precios where proveedor = '2000201' and anio = 2026 and alza", sum(1 for c in lenga if c[2])),
        value("Posiciones de Distribuidora Repuestos Lenga comparadas en 2026",
              "select count(*) from ab_precios where proveedor = '2000201' and anio = 2026", len(lenga)),
        value("Sobrecosto de Distribuidora Repuestos Lenga en 2026", "select sum(sobrecosto) from ab_precios where proveedor = '2000201' and anio = 2026",
              money(sum(c[3] for c in lenga if c[2])), 1),
        value("Posiciones con alza de otros proveedores", "select count(*) from ab_precios where alza and proveedor <> '2000201'",
              sum(1 for c in compared if c[2] and c[0] != PRICE_RAISER)),
        value("Facturas leídas de noviembre de 2026", "select filas from ab_totales where fuente = 'Facturas de proveedor' and mes = date '2026-11-01'",
              len(nov)),
        value("Monto con IVA de las facturas de noviembre de 2026",
              "select total from ab_totales where fuente = 'Facturas de proveedor' and mes = date '2026-11-01'",
              money(sum(r["InvoiceGrossAmount"] for r in nov)), 1),
    ])


# ---------------------------------------------------------------- main


def main():
    for sub in ("sap", "salesforce", "odoo", "mercado"):
        d = DATOS / sub
        if d.exists():
            for f in d.iterdir():
                if f.suffix in (".jsonl", ".json", ".csv"):
                    f.unlink()
    ours_expected, rows = build_market(random.Random(SEED + 1))
    write_market(rows)
    market_facts(rows)
    sap = build_sap_all(random.Random(SEED + 2), ours_expected)
    build_salesforce(random.Random(SEED + 3), sap, ours_expected)
    build_odoo_all(random.Random(SEED + 4))
    expected_pedido_a_cobro(sap)
    expected_capital_de_trabajo(sap)
    expected_abastecimiento(sap)
    FACTS.write()
    print(f"wrote {DATOS} and {HECHOS}")


if __name__ == "__main__":
    main()

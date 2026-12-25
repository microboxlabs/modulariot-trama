# Simulated data

`generar.py` writes the data that the simulators in `mocks/servers/` serve, and `hechos.md` with the figures of the planted findings. `mocks/datos/` is not in git: generate it.

```sh
python3 mocks/generar/generar.py
```

Python 3.12 or later, standard library only. It takes about 4 seconds and writes about 113 MB. The seed is fixed: the same Python version writes the same bytes on every run.

| Folder | System | Company |
| --- | --- | --- |
| `mocks/datos/sap/` | SAP S/4HANA, OData V2 APIs | Velmora Automotriz (simulada), vehicle importer |
| `mocks/datos/salesforce/` | Salesforce Sales Cloud | Velmora Automotriz (simulada) |
| `mocks/datos/mercado/` | New-vehicle registrations, CSV | Velmora's market |
| `mocks/datos/odoo/` | Odoo 17 | Suministros Tornavela (simulada), industrial supplies |

Transactions run from 2025-01-01 to the cut-off, 2026-12-22. Amounts are in CLP.

## Formats

Each system folder has a `schema.json` and one JSONL file per entity set, object or model.

| System | File name | Values |
| --- | --- | --- |
| SAP | `<service>__<EntitySet>.jsonl` | `Edm.DateTime` with display format `Date` is `YYYY-MM-DD`; other `Edm.DateTime` values are `YYYY-MM-DDTHH:MM:SSZ`. Decimals are numbers. The accounting cube holds only customer (`D`) and supplier (`K`) items. |
| Salesforce | `<Object>.jsonl` | Ids have 18 characters. Dates are `YYYY-MM-DD`; datetimes are UTC, `YYYY-MM-DDTHH:MM:SSZ`. |
| Odoo | `<model>.jsonl` | many2one is the related id; x2many is a list of ids; datetimes are UTC, `YYYY-MM-DD HH:MM:SS`. |
| Market | `inscripciones.csv` | UTF-8, `;` separator, one row per month, region, brand, model, version and segment. Months 2025-01 to 2026-11. |

## Expected values of the recipes

The same command writes `recetas/<id>/pruebas/esperado.json` for each recipe folder that has a `receta.json`. The values come from the generator's own records, with the recipe's default parameters, not from the recipe's SQL.

## Changing the data

Edit `generar.py` (data) or `esquemas.py` (fields), run the command, and commit `generar.py`, `esquemas.py`, `hechos.md` and the changed `esperado.json` files together.

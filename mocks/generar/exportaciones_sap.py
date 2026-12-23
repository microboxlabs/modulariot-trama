"""Writes the SAP GUI exports that a client's IT sends for the recipe capital-de-trabajo-archivos.

Reads the simulated SAP data of Velmora Automotriz in `mocks/datos/sap/` and writes FBL5N, FBL1N
and MB51 lists to `mocks/datos/exportaciones/` as SAP GUI writes them with a Spanish logon: `;`
separator, Windows-1252, dates `dd.mm.aaaa`, thousands with `.` and the minus sign after the number.

    python3 mocks/generar/exportaciones_sap.py
"""

import csv
import json
from collections import Counter
from pathlib import Path

MOCKS = Path(__file__).resolve().parent.parent
SAP = MOCKS / "datos" / "sap"
OUT = MOCKS / "datos" / "exportaciones"

CUBE = "API_OPLACCTGDOCITEMCUBE_SRV__A_OperationalAcctgDocItemCube"

PARTIDAS = ["Sociedad", "{cuenta}", "Nombre 1", "Clase de documento", "Nº documento", "Ejercicio", "Posición",
            "Fecha de documento", "Fecha de contabilización", "Vencimiento neto", "Importe en ML", "Moneda local",
            "Fecha de compensación", "Doc.compensación", "Referencia", "Asignación"]
MOVIMIENTOS = ["Material", "Texto breve de material", "Centro", "Lote", "Clase de movimiento", "Documento material",
               "Posición", "Fecha de contabilización", "Cantidad", "Unidad medida base", "Importe ML", "Moneda"]


def rows(name):
    with open(SAP / f"{name}.jsonl", encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def fecha(iso):
    return f"{iso[8:10]}.{iso[5:7]}.{iso[0:4]}" if iso else ""


def numero(x):
    """CLP has no decimals in SAP; negatives carry the sign after the number."""
    n = round(x)
    text = f"{abs(n):,}".replace(",", ".")
    return text + "-" if n < 0 else text


def write(name, header, body):
    OUT.mkdir(parents=True, exist_ok=True)
    with open(OUT / name, "w", encoding="cp1252", newline="") as f:
        out = csv.writer(f, delimiter=";", lineterminator="\r\n")
        out.writerow(header)
        out.writerows(body)
    print(f"{name}: {len(body)} filas")


def partidas(cube, kind, account, names):
    items = sorted((r for r in cube if r["FinancialAccountType"] == kind),
                   key=lambda r: (r[account], r["PostingDate"], r["AccountingDocument"], r["AccountingDocumentItem"]))
    return [[r["CompanyCode"], r[account], names.get(r[account], ""), r["AccountingDocumentType"], r["AccountingDocument"],
             r["FiscalYear"], r["AccountingDocumentItem"], fecha(r["DocumentDate"]), fecha(r["PostingDate"]),
             fecha(r["NetDueDate"]), numero(r["AmountInCompanyCodeCurrency"]), r["CompanyCodeCurrency"],
             fecha(r["ClearingDate"]), r["ClearingAccountingDocument"] or "", r["DocumentReferenceID"], r["AssignmentReference"]]
            for r in items]


def movimientos():
    posted = {(h["MaterialDocumentYear"], h["MaterialDocument"]): h["PostingDate"]
              for h in rows("API_MATERIAL_DOCUMENT_SRV__A_MaterialDocumentHeader")}
    price = {(v["Product"], v["ValuationArea"]): v["MovingAveragePrice"] / v["PriceUnitQty"]
             for v in rows("API_PRODUCT_SRV__A_ProductValuation")}
    text = {d["Product"]: d["ProductDescription"] for d in rows("API_PRODUCT_SRV__A_ProductDescription") if d["Language"] == "ES"}
    body = []
    for i in rows("API_MATERIAL_DOCUMENT_SRV__A_MaterialDocumentItem"):
        sign = -1 if i["DebitCreditCode"] == "H" else 1
        qty = sign * i["QuantityInBaseUnit"]
        when = posted[(i["MaterialDocumentYear"], i["MaterialDocument"])]
        body.append((i["Material"], i["Plant"], when, i["MaterialDocument"], int(i["MaterialDocumentItem"]),
                     [i["Material"], text[i["Material"]], i["Plant"], i["Batch"], i["GoodsMovementType"], i["MaterialDocument"],
                      i["MaterialDocumentItem"], fecha(when), numero(qty), i["MaterialBaseUnit"],
                      numero(qty * price[(i["Material"], i["Plant"])]), i["CompanyCodeCurrency"]]))
    body.sort(key=lambda b: b[:5])
    return [b[5] for b in body]


def main():
    cube = rows(CUBE)
    customers = {c["Customer"]: c["CustomerName"] for c in rows("API_BUSINESS_PARTNER__A_Customer")}
    suppliers = {s["Supplier"]: s["SupplierName"] for s in rows("API_BUSINESS_PARTNER__A_Supplier")}
    header = lambda account: [h.format(cuenta=account) for h in PARTIDAS]
    write("FBL5N_partidas_clientes.csv", header("Cliente"), partidas(cube, "D", "Customer", customers))
    write("FBL1N_partidas_proveedores.csv", header("Proveedor"), partidas(cube, "K", "Supplier", suppliers))
    mb51 = movimientos()
    write("MB51_documentos_material.csv", MOVIMIENTOS, mb51)
    print("clases de movimiento:", dict(sorted(Counter(r[4] for r in mb51).items())))


if __name__ == "__main__":
    main()

select
  f.InvoicingParty as proveedor,
  any_value(s.SupplierName) as proveedor_nombre,
  p.PurchasingGroup as grupo_compras,
  year(f.PostingDate) as anio,
  count(distinct f.SupplierInvoice || '/' || f.FiscalYear) as facturas,
  sum(case when f.SupplierInvoiceIsCreditMemo = 'X' then -1 else 1 end * i.SupplierInvoiceItemAmount) as gasto_neto
from posiciones_factura_sap i
join facturas_sap f using (SupplierInvoice, FiscalYear)
left join pedidos_sap p on p.PurchaseOrder = i.PurchaseOrder
left join proveedores_sap s on s.Supplier = f.InvoicingParty
where not coalesce(f.IsReversal, false)
  and not coalesce(f.IsReversed, false)
group by f.InvoicingParty, p.PurchasingGroup, year(f.PostingDate)

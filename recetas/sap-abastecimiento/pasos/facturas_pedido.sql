with referencias as (
  select
    i.SupplierInvoice,
    i.FiscalYear,
    sum(i.SupplierInvoiceItemAmount) as neto,
    count(distinct i.PurchaseOrder) as pedidos,
    min(i.PurchaseOrder) as primer_pedido,
    max(p.CreationDate) as ultimo_pedido_creado
  from posiciones_factura_sap i
  left join pedidos_sap p on p.PurchaseOrder = i.PurchaseOrder
  group by i.SupplierInvoice, i.FiscalYear
)
select
  f.SupplierInvoice as factura,
  f.FiscalYear as ejercicio,
  f.SupplierInvoiceIDByInvcgParty as referencia,
  f.InvoicingParty as proveedor,
  s.SupplierName as proveedor_nombre,
  f.DocumentDate as fecha_factura,
  f.PostingDate as contabilizada,
  f.DocumentCurrency as moneda,
  f.DocumentCurrency = mode(f.DocumentCurrency) over () as moneda_principal,
  case when f.SupplierInvoiceIsCreditMemo = 'X' then -1 else 1 end * f.InvoiceGrossAmount as monto_bruto,
  case when f.SupplierInvoiceIsCreditMemo = 'X' then -1 else 1 end * coalesce(r.neto, 0) as monto_neto,
  coalesce(r.pedidos, 0) as pedidos,
  r.primer_pedido as pedido,
  r.ultimo_pedido_creado as pedido_creado,
  date_diff('day', f.DocumentDate, r.ultimo_pedido_creado) as dias_antes_del_pedido,
  coalesce(f.DocumentDate < r.ultimo_pedido_creado, false) as antes_del_pedido,
  f.PostingDate > k.corte - interval 12 month as ultimos_12_meses,
  {{min_facturas_antes}} as umbral_facturas,
  {{pct_facturas_antes}} as umbral_facturas_pct
from facturas_sap f
left join referencias r using (SupplierInvoice, FiscalYear)
left join proveedores_sap s on s.Supplier = f.InvoicingParty
cross join fecha_corte k
where not coalesce(f.IsReversal, false)
  and not coalesce(f.IsReversed, false)

select
  'Pedidos de compra' as fuente,
  'API_PURCHASEORDER_PROCESS_SRV/A_PurchaseOrder' as entidad,
  'PurchaseOrderDate' as campo_fecha,
  cast(date_trunc('month', PurchaseOrderDate) as date) as mes,
  count(*) as filas,
  null::double as total,
  null::varchar as campo_total
from pedidos_sap
group by all
union all
select 'Posiciones de pedido', 'API_PURCHASEORDER_PROCESS_SRV/A_PurchaseOrderItem', 'PurchaseOrderDate del pedido',
  cast(date_trunc('month', p.PurchaseOrderDate) as date), count(*),
  sum(i.OrderQuantity * i.NetPriceAmount / nullif(i.NetPriceQuantity, 0)), 'OrderQuantity × NetPriceAmount / NetPriceQuantity'
from posiciones_pedido_sap i
left join pedidos_sap p using (PurchaseOrder)
group by all
union all
select 'Repartos de pedido', 'API_PURCHASEORDER_PROCESS_SRV/A_PurchaseOrderScheduleLine', 'ScheduleLineDeliveryDate',
  cast(date_trunc('month', ScheduleLineDeliveryDate) as date), count(*), sum(ScheduleLineOrderQuantity), 'ScheduleLineOrderQuantity'
from repartos_sap
group by all
union all
select 'Entradas de mercancía', 'API_MATERIAL_DOCUMENT_SRV/A_MaterialDocumentHeader', 'PostingDate',
  cast(date_trunc('month', PostingDate) as date), count(*), null, null
from cabeceras_material_sap
group by all
union all
select 'Posiciones de entrada de mercancía', 'API_MATERIAL_DOCUMENT_SRV/A_MaterialDocumentItem', 'PostingDate de la cabecera',
  cast(date_trunc('month', h.PostingDate) as date), count(*), sum(i.QuantityInBaseUnit), 'QuantityInBaseUnit'
from posiciones_material_sap i
left join cabeceras_material_sap h using (MaterialDocumentYear, MaterialDocument)
group by all
union all
select 'Facturas de proveedor', 'API_SUPPLIERINVOICE_PROCESS_SRV/A_SupplierInvoice', 'PostingDate',
  cast(date_trunc('month', PostingDate) as date), count(*), sum(InvoiceGrossAmount), 'InvoiceGrossAmount'
from facturas_sap
group by all
union all
select 'Posiciones de factura con pedido', 'API_SUPPLIERINVOICE_PROCESS_SRV/A_SuplrInvcItemPurOrdRef', 'PostingDate de la factura',
  cast(date_trunc('month', f.PostingDate) as date), count(*), sum(i.SupplierInvoiceItemAmount), 'SupplierInvoiceItemAmount'
from posiciones_factura_sap i
left join facturas_sap f using (SupplierInvoice, FiscalYear)
group by all
union all
select 'Proveedores', 'API_BUSINESS_PARTNER/A_Supplier', null, null, count(*), null, null
from proveedores_sap

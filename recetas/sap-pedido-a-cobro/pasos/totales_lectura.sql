select 'Pedidos de venta' as fuente, 'API_SALES_ORDER_SRV/A_SalesOrder' as entidad, 'CreationDate' as campo_fecha,
  cast(date_trunc('month', CreationDate) as date) as mes, count(*) as filas, sum(TotalNetAmount) as total, 'TotalNetAmount' as campo_total
from pedidos_sap
group by all
union all
select 'Posiciones de los pedidos', 'API_SALES_ORDER_SRV/A_SalesOrderItem', null, null, count(*), sum(NetAmount), 'NetAmount'
from posiciones_sap
union all
select 'Entregas de salida', 'API_OUTBOUND_DELIVERY_SRV;v=0002/A_OutbDeliveryHeader', 'CreationDate',
  cast(date_trunc('month', CreationDate) as date), count(*), null, null
from entregas_sap
group by all
union all
select 'Posiciones de las entregas', 'API_OUTBOUND_DELIVERY_SRV;v=0002/A_OutbDeliveryItem', null, null, count(*), sum(ActualDeliveryQuantity), 'ActualDeliveryQuantity'
from entrega_posiciones_sap
union all
select 'Partidas de clientes ' || AccountingDocumentType, 'API_OPLACCTGDOCITEMCUBE_SRV/A_OperationalAcctgDocItemCube', 'PostingDate',
  cast(date_trunc('month', PostingDate) as date), count(*), sum(AmountInCompanyCodeCurrency), 'AmountInCompanyCodeCurrency'
from partidas_sap
group by all
union all
select 'Clientes', 'API_BUSINESS_PARTNER/A_Customer', null, null, count(*), null, null
from clientes_sap

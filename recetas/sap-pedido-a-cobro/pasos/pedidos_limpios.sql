select
  SalesOrder as pedido,
  SoldToParty as cliente,
  CreationDate as creado,
  RequestedDeliveryDate as fecha_pedida,
  TotalNetAmount as monto_neto,
  TransactionCurrency as moneda,
  coalesce(nullif(TotalCreditCheckStatus, ''), '-') as estado_credito
from pedidos_sap
where coalesce(OverallSDDocumentRejectionSts, '') <> 'C'

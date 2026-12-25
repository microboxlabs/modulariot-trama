select
  SalesOrder as pedido,
  SoldToParty as cliente_erp,
  cast(TotalNetAmount as double) as monto,
  cast(CreationDate as date) as fecha
from pedidos_sap
where cast(TotalNetAmount as double) >= {{minimo}}

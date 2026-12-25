select
  p.pedido,
  p.fecha,
  p.monto,
  c.Name as cliente,
  c.Region__c as region,
  f.name as factura,
  f.payment_state as estado_pago
from pedidos_limpios p
left join cuentas_crm c on c.AccountNumber = p.cliente_erp
left join facturas_odoo f on f.invoice_origin = p.pedido

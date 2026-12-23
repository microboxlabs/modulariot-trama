select
  p.cliente,
  c.CustomerName as cliente_nombre,
  p.documento,
  p.ejercicio,
  p.posicion,
  p.clase,
  p.factura,
  p.pedido,
  p.contabilizado,
  p.vencimiento,
  p.monto,
  date_diff('day', p.vencimiento, k.corte) as dias_vencido,
  case
    when date_diff('day', p.vencimiento, k.corte) <= 0 then 'Por vencer'
    when date_diff('day', p.vencimiento, k.corte) <= 30 then '1 a 30 días'
    when date_diff('day', p.vencimiento, k.corte) <= 60 then '31 a 60 días'
    when date_diff('day', p.vencimiento, k.corte) <= 90 then '61 a 90 días'
    else 'Más de 90 días'
  end as tramo,
  case
    when date_diff('day', p.vencimiento, k.corte) <= 0 then 1
    when date_diff('day', p.vencimiento, k.corte) <= 30 then 2
    when date_diff('day', p.vencimiento, k.corte) <= 60 then 3
    when date_diff('day', p.vencimiento, k.corte) <= 90 then 4
    else 5
  end as orden_tramo,
  k.corte
from partidas_limpias p
cross join fecha_corte k
left join clientes_sap c on c.Customer = p.cliente
where p.contabilizado <= k.corte and (p.compensado is null or p.compensado > k.corte)

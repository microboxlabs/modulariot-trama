select
  c.sociedad,
  c.cliente,
  c.cliente_nombre,
  c.documento,
  c.ejercicio,
  c.posicion,
  c.clase,
  c.referencia,
  c.contabilizado,
  c.vencimiento,
  c.monto,
  date_diff('day', c.vencimiento, k.corte) as dias_vencido,
  case
    when date_diff('day', c.vencimiento, k.corte) <= 0 then 'Por vencer'
    when date_diff('day', c.vencimiento, k.corte) <= 30 then '1 a 30 días'
    when date_diff('day', c.vencimiento, k.corte) <= 60 then '31 a 60 días'
    when date_diff('day', c.vencimiento, k.corte) <= 90 then '61 a 90 días'
    else 'Más de 90 días'
  end as tramo,
  case
    when date_diff('day', c.vencimiento, k.corte) <= 0 then 1
    when date_diff('day', c.vencimiento, k.corte) <= 30 then 2
    when date_diff('day', c.vencimiento, k.corte) <= 60 then 3
    when date_diff('day', c.vencimiento, k.corte) <= 90 then 4
    else 5
  end as orden_tramo,
  k.corte
from clientes_limpios c
cross join fecha_corte k
where c.contabilizado <= k.corte and (c.compensado is null or c.compensado > k.corte)

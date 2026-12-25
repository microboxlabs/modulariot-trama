select
  p.cuenta as proveedor,
  s.SupplierName as proveedor_nombre,
  p.documento,
  p.ejercicio,
  p.posicion,
  p.clase,
  p.contabilizado,
  p.vencimiento,
  p.saldo,
  date_diff('day', p.vencimiento, k.corte) as dias_vencido,
  case
    when date_diff('day', p.vencimiento, k.corte) <= 0 then 'Por vencer'
    when date_diff('day', p.vencimiento, k.corte) <= 30 then '1 a 30 días'
    when date_diff('day', p.vencimiento, k.corte) <= 60 then '31 a 60 días'
    else 'Más de 60 días'
  end as tramo,
  case
    when date_diff('day', p.vencimiento, k.corte) <= 0 then 1
    when date_diff('day', p.vencimiento, k.corte) <= 30 then 2
    when date_diff('day', p.vencimiento, k.corte) <= 60 then 3
    else 4
  end as orden_tramo,
  cast(date_trunc('week', greatest(p.vencimiento, k.corte)) as date) as semana_pago
from partidas p
cross join fecha_corte k
left join proveedores_sap s on s.Supplier = p.cuenta
where p.tipo_cuenta = 'K' and p.contabilizado <= k.corte and (p.compensado is null or p.compensado > k.corte)

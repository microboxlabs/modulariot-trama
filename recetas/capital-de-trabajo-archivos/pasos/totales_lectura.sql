select 'FBL5N' as transaccion, 'Partidas de clientes' as archivo, clase, cast(date_trunc('month', contabilizado) as date) as mes,
  count(*) as filas, sum(monto) as importe, cast(null as decimal(18, 3)) as cantidad
from clientes_limpios
group by all
union all
select 'FBL1N', 'Partidas de proveedores', clase, cast(date_trunc('month', contabilizado) as date),
  count(*), sum(monto), null
from proveedores_limpios
group by all
union all
select 'MB51', 'Documentos de material', clase_movimiento, cast(date_trunc('month', contabilizado) as date),
  count(*), sum(valor), sum(cantidad)
from movimientos_limpios
group by all

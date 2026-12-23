with a as (select * from capital_por_fecha where tipo_fecha = 'Comparación'),
b as (select * from capital_por_fecha where tipo_fecha = 'Corte')
select 1 as orden, 'Clientes' as componente, 'DSO' as indicador, a.fecha as fecha_inicial, b.fecha as fecha_final,
  a.dso as dias_inicial, b.dso as dias_final, round(b.dso - a.dso, 1) as efecto_dias,
  a.cuentas_por_cobrar as saldo_inicial, b.cuentas_por_cobrar as saldo_final, b.cuentas_por_cobrar - a.cuentas_por_cobrar as uso_de_caja
from a, b
union all
select 2, 'Inventario', 'DIO', a.fecha, b.fecha, a.dio, b.dio, round(b.dio - a.dio, 1),
  a.inventario, b.inventario, b.inventario - a.inventario
from a, b
union all
select 3, 'Proveedores', 'DPO', a.fecha, b.fecha, a.dpo, b.dpo, round(a.dpo - b.dpo, 1),
  a.cuentas_por_pagar, b.cuentas_por_pagar, a.cuentas_por_pagar - b.cuentas_por_pagar
from a, b
union all
select 4, 'Total', 'Ciclo de caja', a.fecha, b.fecha, a.ccc, b.ccc, round(b.ccc - a.ccc, 1),
  a.capital_trabajo, b.capital_trabajo, b.capital_trabajo - a.capital_trabajo
from a, b

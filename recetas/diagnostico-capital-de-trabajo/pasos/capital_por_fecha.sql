with saldos as (
  select
    x.fecha,
    x.tipo_fecha,
    coalesce(sum(p.saldo) filter (where p.tipo_cuenta = 'D' and p.contabilizado <= x.fecha and (p.compensado is null or p.compensado > x.fecha)), 0) as cuentas_por_cobrar,
    coalesce(sum(p.saldo) filter (where p.factura_venta and p.contabilizado between x.fecha - 89 and x.fecha), 0) as ventas_90d,
    coalesce(sum(p.saldo) filter (where p.tipo_cuenta = 'K' and p.contabilizado <= x.fecha and (p.compensado is null or p.compensado > x.fecha)), 0) as cuentas_por_pagar
  from fechas_calculo x
  cross join partidas p
  group by x.fecha, x.tipo_fecha
),
diario as (
  select fecha as dia, sum(valor) as valor_dia, -sum(valor) filter (where salida_venta) as costo_dia
  from movimientos
  group by fecha
),
existencias as (
  select
    x.fecha,
    x.tipo_fecha,
    coalesce(sum(d.valor_dia) filter (where d.dia <= x.fecha), 0) as inventario,
    coalesce(sum(d.costo_dia) filter (where d.dia between x.fecha - 89 and x.fecha), 0) as costo_ventas_90d
  from fechas_calculo x
  cross join diario d
  group by x.fecha, x.tipo_fecha
)
select
  s.fecha,
  s.tipo_fecha,
  s.cuentas_por_cobrar,
  s.ventas_90d,
  e.inventario,
  e.costo_ventas_90d,
  s.cuentas_por_pagar,
  s.cuentas_por_cobrar + e.inventario - s.cuentas_por_pagar as capital_trabajo,
  round(90 * s.cuentas_por_cobrar / nullif(s.ventas_90d, 0), 1) as dso,
  round(90 * e.inventario / nullif(e.costo_ventas_90d, 0), 1) as dio,
  round(90 * s.cuentas_por_pagar / nullif(e.costo_ventas_90d, 0), 1) as dpo,
  round(round(90 * s.cuentas_por_cobrar / nullif(s.ventas_90d, 0), 1) + round(90 * e.inventario / nullif(e.costo_ventas_90d, 0), 1)
    - round(90 * s.cuentas_por_pagar / nullif(e.costo_ventas_90d, 0), 1), 1) as ccc,
  s.fecha - 89 >= date '{{desde}}' as ventana_completa
from saldos s
join existencias e using (fecha, tipo_fecha)

with k as (
  select corte, primera_partida_cliente, primer_movimiento from fecha_corte
),
fechas as (
  select cast(last_day(cast(m as date)) as date) as fecha
  from k, range(cast(date_trunc('month', k.primera_partida_cliente) as timestamp), cast(k.corte as timestamp), interval 1 month) as t(m)
  where last_day(cast(m as date)) < k.corte
  union all
  select corte from k
),
cxc as (
  select
    x.fecha,
    coalesce(sum(c.monto) filter (where c.contabilizado <= x.fecha and (c.compensado is null or c.compensado > x.fecha)), 0) as cartera,
    coalesce(sum(c.monto) filter (where c.es_factura and c.contabilizado between x.fecha - ({{dias_ventana}} - 1) and x.fecha), 0) as facturado,
    coalesce(sum(c.monto) filter (where c.contabilizado <= x.fecha and (c.compensado is null or c.compensado > x.fecha) and date_diff('day', c.vencimiento, x.fecha) > 90), 0) as vencido_90
  from fechas x
  cross join clientes_limpios c
  group by x.fecha
),
cxp as (
  select
    x.fecha,
    coalesce(-sum(p.monto) filter (where p.contabilizado <= x.fecha and (p.compensado is null or p.compensado > x.fecha)), 0) as proveedores
  from fechas x
  cross join proveedores_limpios p
  group by x.fecha
),
inv as (
  select
    x.fecha,
    coalesce(sum(m.valor) filter (where m.contabilizado <= x.fecha), 0) as stock,
    coalesce(-sum(m.valor) filter (where m.es_costo_venta and m.contabilizado between x.fecha - ({{dias_ventana}} - 1) and x.fecha), 0) as costo_ventas
  from fechas x
  cross join movimientos_limpios m
  group by x.fecha
),
dias as (
  select
    x.fecha,
    a.cartera,
    a.facturado,
    a.vencido_90,
    i.stock,
    i.costo_ventas,
    p.proveedores,
    {{dias_ventana}} * a.cartera / nullif(a.facturado, 0) as dso,
    {{dias_ventana}} * i.stock / nullif(i.costo_ventas, 0) as dio,
    {{dias_ventana}} * p.proveedores / nullif(i.costo_ventas, 0) as dpo,
    x.fecha - ({{dias_ventana}} - 1) >= k.primera_partida_cliente and x.fecha - ({{dias_ventana}} - 1) >= k.primer_movimiento as ventana_completa,
    x.fecha = k.corte as es_corte
  from fechas x
  cross join k
  join cxc a on a.fecha = x.fecha
  join cxp p on p.fecha = x.fecha
  join inv i on i.fecha = x.fecha
),
serie as (
  select
    *,
    round(dso, 1) + round(dio, 1) - round(dpo, 1) as ccc,
    case when lag(ventana_completa, 3) over (order by fecha) then lag(round(dso, 1) + round(dio, 1) - round(dpo, 1), 3) over (order by fecha) end as ccc_3m,
    lag(fecha, 3) over (order by fecha) as fecha_3m,
    case when lag(ventana_completa, 12) over (order by fecha) then lag(dpo, 12) over (order by fecha) end as dpo_12m,
    lag(fecha, 12) over (order by fecha) as fecha_12m
  from dias
)
select
  fecha,
  cartera,
  facturado as facturado_ventana,
  vencido_90,
  stock,
  costo_ventas as costo_ventas_ventana,
  proveedores,
  round(dso, 1) as dso,
  round(dio, 1) as dio,
  round(dpo, 1) as dpo,
  round(ccc, 1) as ccc,
  ventana_completa,
  es_corte,
  round(ccc_3m, 1) as ccc_hace_3m,
  fecha_3m as fecha_hace_3m,
  round(round(ccc, 1) - round(ccc_3m, 1), 1) as alza_ccc_3m,
  round(dpo_12m, 1) as dpo_hace_12m,
  fecha_12m as fecha_hace_12m,
  round(round(dpo_12m, 1) - round(dpo, 1), 1) as baja_dpo_12m,
  coalesce(round(ccc, 1) - round(ccc_3m, 1) > {{alza_ccc_dias}}, false) as ccc_en_alza,
  coalesce(round(dio, 1) > {{dio_maximo}}, false) as dio_sobre_maximo,
  coalesce(round(dpo_12m, 1) - round(dpo, 1) > {{baja_dpo_dias}}, false) as dpo_en_baja,
  cast({{dio_maximo}} as double) as dio_maximo
from serie

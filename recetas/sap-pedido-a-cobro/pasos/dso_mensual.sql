with k as (
  select corte, (select min(contabilizado) from partidas_limpias) as primera from fecha_corte
),
fechas as (
  select cast(last_day(cast(m as date)) as date) as fecha
  from k, range(cast(date_trunc('month', k.primera) as timestamp), cast(k.corte as timestamp), interval 1 month) as t(m)
  where last_day(cast(m as date)) < k.corte
  union all
  select corte from k
)
select
  x.fecha,
  coalesce(sum(p.monto) filter (where p.contabilizado <= x.fecha and (p.compensado is null or p.compensado > x.fecha)), 0) as cartera,
  coalesce(sum(p.monto) filter (where p.es_factura and p.contabilizado between x.fecha - 89 and x.fecha), 0) as facturado_90d,
  coalesce(sum(p.monto) filter (where p.contabilizado <= x.fecha and (p.compensado is null or p.compensado > x.fecha) and date_diff('day', p.vencimiento, x.fecha) > 90), 0) as vencido_90,
  round(90 * cartera / nullif(facturado_90d, 0), 1) as dso,
  x.fecha - 89 >= any_value(k.primera) as ventana_completa
from fechas x
cross join k
cross join partidas_limpias p
group by x.fecha

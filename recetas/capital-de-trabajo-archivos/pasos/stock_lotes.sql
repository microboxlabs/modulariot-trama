with k as (
  select corte from fecha_corte
),
m as (
  select v.* from movimientos_limpios v cross join k where v.contabilizado <= k.corte
),
con_lote as (
  select
    centro,
    material,
    any_value(material_texto) as material_texto,
    lote,
    min(contabilizado) filter (where cantidad > 0) as entrada,
    sum(cantidad) as cantidad,
    sum(valor) as valor
  from m
  where lote is not null
  group by centro, material, lote
  having sum(cantidad) > 0
),
sin_lote as (
  select centro, material, any_value(material_texto) as material_texto, sum(cantidad) as cantidad, sum(valor) as valor
  from m
  where lote is null
  group by centro, material
  having sum(cantidad) > 0
),
entradas as (
  select
    centro,
    material,
    contabilizado as entrada,
    cantidad,
    sum(cantidad) over (partition by centro, material order by contabilizado desc, documento desc, posicion desc rows unbounded preceding) as acumulado
  from m
  where lote is null and cantidad > 0
),
capas as (
  select
    e.centro,
    e.material,
    s.material_texto,
    cast(null as varchar) as lote,
    e.entrada,
    least(e.cantidad, s.cantidad - (e.acumulado - e.cantidad)) as cantidad,
    s.valor / s.cantidad * least(e.cantidad, s.cantidad - (e.acumulado - e.cantidad)) as valor
  from entradas e
  join sin_lote s on s.centro = e.centro and s.material = e.material
  where e.acumulado - e.cantidad < s.cantidad
),
todo as (
  select centro, material, material_texto, lote, entrada, cantidad, cast(valor as double) as valor from con_lote
  union all
  select centro, material, material_texto, lote, entrada, cantidad, cast(valor as double) from capas
)
select
  t.centro,
  t.material,
  t.material_texto,
  t.lote,
  t.entrada,
  t.cantidad,
  t.valor,
  date_diff('day', t.entrada, k.corte) as dias_en_stock,
  case
    when date_diff('day', t.entrada, k.corte) <= 30 then 'Hasta 30 días'
    when date_diff('day', t.entrada, k.corte) <= 60 then '31 a 60 días'
    when date_diff('day', t.entrada, k.corte) <= 90 then '61 a 90 días'
    when date_diff('day', t.entrada, k.corte) <= 120 then '91 a 120 días'
    else 'Más de 120 días'
  end as tramo,
  case
    when date_diff('day', t.entrada, k.corte) <= 30 then 1
    when date_diff('day', t.entrada, k.corte) <= 60 then 2
    when date_diff('day', t.entrada, k.corte) <= 90 then 3
    when date_diff('day', t.entrada, k.corte) <= 120 then 4
    else 5
  end as orden_tramo,
  date_diff('day', t.entrada, k.corte) > {{dias_stock_antiguo}} as antiguo,
  k.corte
from todo t
cross join k

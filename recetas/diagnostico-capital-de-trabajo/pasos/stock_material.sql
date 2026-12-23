with lotes as (
  select
    centro,
    material,
    any_value(descripcion) as descripcion,
    sum(cantidad) as cantidad,
    sum(valor) as valor,
    coalesce(sum(cantidad) filter (where antiguo), 0) as cantidad_antigua,
    coalesce(sum(valor) filter (where antiguo), 0) as valor_antiguo,
    min(fecha_entrada) as entrada_mas_antigua
  from stock_lotes
  group by centro, material
),
salidas as (
  select m.centro, m.material, -sum(m.cantidad) as salidas_90d
  from movimientos m
  cross join fecha_corte k
  where m.cantidad < 0 and m.fecha between k.corte - 89 and k.corte
  group by m.centro, m.material
)
select
  l.centro,
  l.material,
  l.descripcion,
  l.cantidad,
  l.valor,
  l.cantidad_antigua,
  l.valor_antiguo,
  l.entrada_mas_antigua,
  coalesce(s.salidas_90d, 0) as salidas_90d,
  round(l.cantidad / nullif(s.salidas_90d / 90.0, 0)) as cobertura_dias,
  cast({{dias_antiguedad}} as integer) as umbral_dias,
  l.cantidad_antigua > 0 as stock_antiguo
from lotes l
left join salidas s using (centro, material)

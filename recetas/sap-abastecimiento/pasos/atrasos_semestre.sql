select
  e.proveedor,
  any_value(e.proveedor_nombre) as proveedor_nombre,
  e.semestre,
  e.inicio_semestre,
  count(*) as posiciones,
  count(*) filter (where e.atrasada) as atrasadas,
  round(100.0 * count(*) filter (where e.atrasada) / count(*), 1) as pct_atrasadas,
  round(avg(e.dias_atraso) filter (where e.atrasada), 1) as dias_atraso_promedio,
  max(e.dias_atraso) as dias_atraso_maximo,
  {{umbral_atraso_pct}} as umbral_pct,
  100.0 * count(*) filter (where e.atrasada) / count(*) >= {{umbral_atraso_pct}} as sobre_umbral,
  e.inicio_semestre = make_date(year(k.corte), case when month(k.corte) <= 6 then 1 else 7 end, 1) as semestre_actual
from entregas e
cross join fecha_corte k
group by e.proveedor, e.semestre, e.inicio_semestre, k.corte

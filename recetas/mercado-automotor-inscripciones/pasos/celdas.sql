with t as (
  select
    region,
    segmento,
    cast(coalesce(sum(inscripciones) filter (where en_ventana_anterior), 0) as bigint) as mercado_anterior,
    cast(coalesce(sum(inscripciones) filter (where en_ventana), 0) as bigint) as mercado,
    cast(coalesce(sum(inscripciones) filter (where en_ventana_anterior and es_propia), 0) as bigint) as propias_anterior,
    cast(coalesce(sum(inscripciones) filter (where en_ventana and es_propia), 0) as bigint) as propias,
    cast(coalesce(sum(inscripciones) filter (where en_acumulado_anterior), 0) as bigint) as acumulado_anterior,
    cast(coalesce(sum(inscripciones) filter (where en_acumulado), 0) as bigint) as acumulado
  from inscripciones_periodos
  group by region, segmento
),
c as (
  select
    t.*,
    100.0 * t.propias_anterior / nullif(t.mercado_anterior, 0) as p_anterior,
    100.0 * t.propias / nullif(t.mercado, 0) as p
  from t
)
select
  c.region,
  c.segmento,
  c.mercado_anterior,
  c.mercado,
  c.propias_anterior,
  c.propias,
  round(c.p_anterior, 1) as participacion_anterior,
  round(c.p, 1) as participacion,
  round(c.p - c.p_anterior, 1) as cambio_puntos,
  coalesce(c.p - c.p_anterior < -{{umbral_puntos}} and c.mercado >= {{mercado_minimo}}, false) as cae,
  c.acumulado_anterior,
  c.acumulado,
  round(100.0 * (c.acumulado - c.acumulado_anterior) / nullif(c.acumulado_anterior, 0), 1) as crecimiento_pct,
  k.periodo,
  k.periodo_anterior,
  k.corte
from c
cross join fecha_corte k

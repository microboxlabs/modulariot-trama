with m as (
  select
    region,
    segmento,
    marca,
    bool_or(es_propia) as es_propia,
    cast(coalesce(sum(inscripciones) filter (where en_ventana_anterior), 0) as bigint) as inscripciones_anterior,
    cast(coalesce(sum(inscripciones) filter (where en_ventana), 0) as bigint) as inscripciones
  from inscripciones_periodos
  group by region, segmento, marca
),
s as (
  select
    m.*,
    c.mercado_anterior,
    c.mercado,
    c.cae as celda_cae,
    c.cambio_puntos as cambio_propias,
    c.periodo,
    c.periodo_anterior,
    100.0 * m.inscripciones_anterior / nullif(c.mercado_anterior, 0) as p_anterior,
    100.0 * m.inscripciones / nullif(c.mercado, 0) as p
  from m
  join celdas c on c.region = m.region and c.segmento = m.segmento
)
select
  region,
  segmento,
  marca,
  es_propia,
  inscripciones_anterior,
  inscripciones,
  mercado_anterior,
  mercado,
  round(p_anterior, 1) as participacion_anterior,
  round(p, 1) as participacion,
  round(p - p_anterior, 1) as cambio_puntos,
  celda_cae,
  cambio_propias,
  coalesce(not es_propia and celda_cae and p - p_anterior > {{umbral_puntos}}, false) as gana,
  periodo,
  periodo_anterior
from s

with v as (
  select
    marca,
    modelo,
    segmento,
    version,
    bool_or(es_propia) as es_propia,
    cast(coalesce(sum(inscripciones) filter (where en_ventana_anterior), 0) as bigint) as inscripciones_anterior,
    cast(coalesce(sum(inscripciones) filter (where en_ventana), 0) as bigint) as inscripciones
  from inscripciones_periodos
  group by marca, modelo, segmento, version
),
s as (
  select
    v.*,
    count(*) over (partition by marca, modelo) as versiones,
    100.0 * inscripciones_anterior / nullif(sum(inscripciones_anterior) over (partition by marca, modelo), 0) as p_anterior,
    100.0 * inscripciones / nullif(sum(inscripciones) over (partition by marca, modelo), 0) as p
  from v
)
select
  s.marca,
  s.modelo,
  s.segmento,
  s.version,
  s.es_propia,
  s.versiones,
  s.inscripciones_anterior,
  s.inscripciones,
  round(s.p_anterior, 1) as participacion_anterior,
  round(s.p, 1) as participacion,
  round(s.p - s.p_anterior, 1) as cambio_puntos,
  k.periodo,
  k.periodo_anterior
from s
cross join fecha_corte k

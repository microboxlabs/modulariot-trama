with o as (
  select
    concesionario,
    bool_or(con_concesionario) as con_concesionario,
    any_value(region) as region,
    any_value(inicio_texto) as inicio_texto,
    count(*) as oportunidades,
    count(*) filter (where llego_prueba) as llegaron_prueba,
    count(*) filter (where llego_cotizacion) as llegaron_cotizacion,
    count(*) filter (where cerrada and llego_prueba) as pruebas_cerradas,
    count(*) filter (where ganada and llego_prueba) as pruebas_ganadas,
    count(*) filter (where cerrada) as cerradas,
    count(*) filter (where ganada) as ganadas,
    count(*) filter (where not cerrada) as abiertas,
    count(*) filter (where detenida) as cotizaciones_detenidas,
    coalesce(sum(monto) filter (where detenida), 0) as monto_detenido,
    max(dias_en_etapa) filter (where detenida) as dias_max_detenida,
    count(*) filter (where postergada and not cerrada) as postergadas,
    coalesce(sum(monto) filter (where postergada and not cerrada), 0) as monto_postergado
  from oportunidades_estado
  group by concesionario
),
p as (
  select
    concesionario,
    count(*) as prospectos,
    count(*) filter (where sin_llamar) as prospectos_sin_llamar,
    max(horas_sin_llamar) filter (where sin_llamar) as horas_max_sin_llamar,
    median(horas_primera_llamada) as mediana_horas
  from prospectos_estado
  group by concesionario
),
g as (
  select
    coalesce(o.concesionario, p.concesionario) as concesionario,
    coalesce(o.con_concesionario, p.concesionario <> 'Sin concesionario') as con_concesionario,
    o.region,
    o.inicio_texto,
    coalesce(o.oportunidades, 0) as oportunidades,
    coalesce(o.llegaron_prueba, 0) as llegaron_prueba,
    coalesce(o.llegaron_cotizacion, 0) as llegaron_cotizacion,
    coalesce(o.pruebas_cerradas, 0) as pruebas_cerradas,
    coalesce(o.pruebas_ganadas, 0) as pruebas_ganadas,
    coalesce(o.cerradas, 0) as cerradas,
    coalesce(o.ganadas, 0) as ganadas,
    coalesce(o.abiertas, 0) as abiertas,
    coalesce(o.cotizaciones_detenidas, 0) as cotizaciones_detenidas,
    coalesce(o.monto_detenido, 0) as monto_detenido,
    o.dias_max_detenida,
    coalesce(o.postergadas, 0) as postergadas,
    coalesce(o.monto_postergado, 0) as monto_postergado,
    coalesce(p.prospectos, 0) as prospectos,
    coalesce(p.prospectos_sin_llamar, 0) as prospectos_sin_llamar,
    p.horas_max_sin_llamar,
    p.mediana_horas
  from o
  full join p on p.concesionario = o.concesionario
),
r as (
  select
    g.*,
    cast(sum(pruebas_ganadas) filter (where con_concesionario) over () - pruebas_ganadas as bigint) as red_ganadas,
    cast(sum(pruebas_cerradas) filter (where con_concesionario) over () - pruebas_cerradas as bigint) as red_cerradas
  from g
)
select
  concesionario,
  con_concesionario,
  region,
  oportunidades,
  llegaron_prueba,
  llegaron_cotizacion,
  pruebas_cerradas,
  pruebas_ganadas,
  round(100.0 * pruebas_ganadas / nullif(pruebas_cerradas, 0), 1) as tasa_prueba_venta,
  round(100.0 * red_ganadas / nullif(red_cerradas, 0), 1) as tasa_red,
  con_concesionario and coalesce(
    pruebas_cerradas >= {{minimo_pruebas}}
      and 1.0 * pruebas_ganadas / nullif(pruebas_cerradas, 0) < 0.5 * red_ganadas / nullif(red_cerradas, 0),
    false
  ) as bajo,
  cerradas,
  ganadas,
  round(100.0 * ganadas / nullif(cerradas, 0), 1) as tasa_cierre,
  abiertas,
  cotizaciones_detenidas,
  monto_detenido,
  dias_max_detenida,
  postergadas,
  monto_postergado,
  prospectos,
  prospectos_sin_llamar,
  horas_max_sin_llamar,
  round(mediana_horas, 1) as mediana_horas,
  cotizaciones_detenidas >= {{minimo_concesionario}} as alerta_cotizaciones,
  postergadas >= {{minimo_concesionario}} as alerta_postergadas,
  prospectos_sin_llamar >= {{minimo_concesionario}} as alerta_prospectos,
  {{dias_cotizacion}} as dias_cotizacion,
  {{veces_postergacion}} as veces_postergacion,
  {{horas_llamada}} as horas_llamada,
  inicio_texto
from r

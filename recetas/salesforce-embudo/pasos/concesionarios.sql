with o as (
  select
    concesionario,
    any_value(region) as region,
    count(*) filter (where cerrada and llego_prueba) as pruebas_cerradas,
    count(*) filter (where ganada and llego_prueba) as pruebas_ganadas,
    count(*) filter (where cerrada) as cerradas,
    count(*) filter (where ganada) as ganadas,
    count(*) filter (where not cerrada) as abiertas,
    count(*) filter (where detenida) as cotizaciones_detenidas,
    coalesce(sum(monto) filter (where detenida), 0) as monto_detenido,
    count(*) filter (where postergada and not cerrada) as postergadas
  from oportunidades_estado
  where con_concesionario
  group by concesionario
),
r as (
  select
    o.*,
    cast(sum(pruebas_ganadas) over () - pruebas_ganadas as bigint) as red_ganadas,
    cast(sum(pruebas_cerradas) over () - pruebas_cerradas as bigint) as red_cerradas
  from o
),
p as (
  select
    concesionario,
    count(*) as prospectos,
    count(*) filter (where sin_llamar) as prospectos_sin_llamar,
    median(horas_primera_llamada) as mediana_horas
  from prospectos_estado
  group by concesionario
)
select
  r.concesionario,
  r.region,
  r.pruebas_cerradas,
  r.pruebas_ganadas,
  round(100.0 * r.pruebas_ganadas / nullif(r.pruebas_cerradas, 0), 1) as tasa_prueba_venta,
  round(100.0 * r.red_ganadas / nullif(r.red_cerradas, 0), 1) as tasa_red,
  coalesce(
    r.pruebas_cerradas >= {{minimo_pruebas}}
      and 1.0 * r.pruebas_ganadas / r.pruebas_cerradas < 0.5 * r.red_ganadas / nullif(r.red_cerradas, 0),
    false
  ) as bajo,
  r.cerradas,
  r.ganadas,
  round(100.0 * r.ganadas / nullif(r.cerradas, 0), 1) as tasa_cierre,
  r.abiertas,
  r.cotizaciones_detenidas,
  r.monto_detenido,
  r.postergadas,
  coalesce(p.prospectos, 0) as prospectos,
  coalesce(p.prospectos_sin_llamar, 0) as prospectos_sin_llamar,
  round(p.mediana_horas, 1) as mediana_horas
from r
left join p using (concesionario)

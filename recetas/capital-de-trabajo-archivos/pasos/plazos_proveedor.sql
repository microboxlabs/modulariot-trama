with facturas as (
  select
    proveedor,
    proveedor_nombre,
    cast(date_trunc('quarter', contabilizado) as date) as inicio_trimestre,
    -monto as monto,
    date_diff('day', contabilizado, vencimiento) as plazo,
    date_diff('day', contabilizado, compensado) as dias_hasta_pago
  from proveedores_limpios
  where es_factura
),
trimestres as (
  select
    proveedor,
    any_value(proveedor_nombre) as proveedor_nombre,
    inicio_trimestre,
    count(*) as facturas,
    sum(monto) as monto,
    round(sum(plazo * monto) / nullif(sum(monto), 0), 1) as plazo_dias,
    round(sum(dias_hasta_pago * monto) filter (where dias_hasta_pago is not null)
      / nullif(sum(monto) filter (where dias_hasta_pago is not null), 0), 1) as dias_pago
  from facturas
  group by proveedor, inicio_trimestre
)
select
  t.proveedor,
  t.proveedor_nombre,
  year(t.inicio_trimestre) || '-T' || quarter(t.inicio_trimestre) as trimestre,
  t.inicio_trimestre,
  t.facturas,
  t.monto,
  t.plazo_dias,
  t.dias_pago,
  a.plazo_dias as plazo_anio_anterior,
  round(t.plazo_dias - a.plazo_dias, 1) as cambio_plazo,
  t.inicio_trimestre = cast(date_trunc('quarter', k.corte) as date) as trimestre_actual
from trimestres t
cross join fecha_corte k
left join trimestres a on a.proveedor = t.proveedor and a.inicio_trimestre = cast(t.inicio_trimestre - interval 1 year as date)

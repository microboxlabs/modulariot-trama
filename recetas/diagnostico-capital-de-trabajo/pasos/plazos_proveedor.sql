with facturas as (
  select
    p.cuenta as proveedor,
    cast(date_trunc('quarter', p.contabilizado) as date) as inicio_trimestre,
    p.saldo,
    date_diff('day', p.contabilizado, p.vencimiento) as plazo,
    date_diff('day', p.contabilizado, p.compensado) as dias_hasta_pago
  from partidas p
  where p.factura_proveedor and p.contabilizado >= date '{{desde}}'
),
trimestres as (
  select
    proveedor,
    inicio_trimestre,
    count(*) as facturas,
    sum(saldo) as monto,
    round(sum(plazo * saldo) / sum(saldo), 1) as plazo_dias,
    round(sum(dias_hasta_pago * saldo) filter (where dias_hasta_pago is not null)
          / sum(saldo) filter (where dias_hasta_pago is not null), 1) as dias_pago
  from facturas
  group by proveedor, inicio_trimestre
)
select
  t.proveedor,
  s.SupplierName as proveedor_nombre,
  year(t.inicio_trimestre) || '-T' || quarter(t.inicio_trimestre) as trimestre,
  t.inicio_trimestre,
  t.facturas,
  t.monto,
  t.plazo_dias,
  t.dias_pago,
  a.plazo_dias as plazo_anio_anterior,
  round(t.plazo_dias - a.plazo_dias, 1) as cambio_plazo,
  coalesce(t.plazo_dias - a.plazo_dias <= -{{dias_cambio_plazo}}, false) as plazo_acortado,
  t.inicio_trimestre = cast(date_trunc('quarter', k.corte) as date) as trimestre_actual
from trimestres t
cross join fecha_corte k
left join trimestres a on a.proveedor = t.proveedor and a.inicio_trimestre = cast(t.inicio_trimestre - interval 1 year as date)
left join proveedores_sap s on s.Supplier = t.proveedor

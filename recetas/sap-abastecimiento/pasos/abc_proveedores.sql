with por_proveedor as (
  select proveedor, any_value(proveedor_nombre) as proveedor_nombre, count(*) as facturas, sum(monto_neto) as gasto_neto
  from facturas_pedido
  group by proveedor
),
grupo_mayor as (
  select proveedor, arg_max(grupo_compras, gasto) as grupo_principal
  from (select proveedor, grupo_compras, sum(gasto_neto) as gasto from gasto_anual group by proveedor, grupo_compras)
  group by proveedor
),
acumulado as (
  select
    pp.*,
    g.grupo_principal,
    100 * pp.gasto_neto / sum(pp.gasto_neto) over () as participacion,
    100 * sum(pp.gasto_neto) over (order by pp.gasto_neto desc, pp.proveedor rows unbounded preceding) / sum(pp.gasto_neto) over () as participacion_acumulada
  from por_proveedor pp
  left join grupo_mayor g using (proveedor)
)
select
  row_number() over (order by gasto_neto desc, proveedor) as puesto,
  proveedor,
  proveedor_nombre,
  grupo_principal,
  facturas,
  gasto_neto,
  round(participacion, 1) as participacion,
  round(participacion_acumulada, 1) as participacion_acumulada,
  case
    when participacion_acumulada - participacion < {{pct_clase_a}} then 'A'
    when participacion_acumulada - participacion < {{pct_clase_b}} then 'B'
    else 'C'
  end as clase
from acumulado

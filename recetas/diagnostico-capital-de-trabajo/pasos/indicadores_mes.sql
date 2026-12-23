select
  fecha,
  tipo_fecha = 'Corte' as es_corte,
  ventana_completa,
  cuentas_por_cobrar,
  ventas_90d,
  inventario,
  costo_ventas_90d,
  cuentas_por_pagar,
  capital_trabajo,
  dso,
  dio,
  dpo,
  ccc,
  cast({{meta_ccc}} as double) as meta_ccc,
  ccc > {{meta_ccc}} as sobre_meta
from capital_por_fecha
where tipo_fecha <> 'Comparación'
order by fecha

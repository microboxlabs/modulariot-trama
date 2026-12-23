select
  planta,
  trimestre,
  inicio_trimestre,
  count(*) as pedidos,
  count(*) filter (where otif) as pedidos_otif,
  round(100.0 * count(*) filter (where otif) / count(*), 1) as otif_pct,
  count(*) filter (where resultado = 'Completo con atraso') as con_atraso,
  count(*) filter (where resultado = 'Incompleto') as incompletos,
  count(*) filter (where resultado = 'Sin salida') as sin_salida,
  count(*) filter (where resultado = 'Retenido por crédito') as retenidos,
  cast({{meta_otif}} as double) as meta_pct,
  100.0 * count(*) filter (where otif) / count(*) < {{meta_otif}} as bajo_meta,
  inicio_trimestre = cast(date_trunc('quarter', max(corte)) as date) as trimestre_actual
from pedidos_o2c
where evaluable
group by planta, trimestre, inicio_trimestre

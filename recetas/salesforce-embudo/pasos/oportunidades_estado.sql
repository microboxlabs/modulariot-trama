select
  o.*,
  coalesce(h.llego_prueba, o.etapa = '{{etapa_prueba}}') as llego_prueba,
  coalesce(h.llego_cotizacion, o.etapa = '{{etapa_cotizacion}}') as llego_cotizacion,
  coalesce(h.postergaciones, 0) as postergaciones,
  coalesce(h.postergaciones, 0) >= {{veces_postergacion}} as postergada,
  year(o.fecha_cierre) as anio_cierre,
  case when o.cerrada then o.fecha_cierre - o.creada end as dias_ciclo,
  k.corte - cast(o.ultimo_cambio_etapa as date) as dias_en_etapa,
  coalesce(not o.cerrada and o.etapa = '{{etapa_cotizacion}}' and k.corte - cast(o.ultimo_cambio_etapa as date) > {{dias_cotizacion}}, false) as detenida,
  k.corte,
  k.inicio_trimestre,
  k.inicio_texto
from oportunidades_limpias o
left join historial_oportunidad h using (oportunidad)
cross join fecha_corte k

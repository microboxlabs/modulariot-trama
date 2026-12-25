select
  i.mes,
  i.region,
  i.segmento,
  i.marca,
  i.modelo,
  i.version,
  i.es_propia,
  i.inscripciones,
  i.mes between k.desde and k.corte as en_ventana,
  i.mes between k.desde_anterior and k.corte_anterior as en_ventana_anterior,
  i.mes between k.inicio_anio and k.corte as en_acumulado,
  i.mes between k.inicio_anio_anterior and k.corte_anterior as en_acumulado_anterior,
  k.corte
from inscripciones_limpias i
cross join fecha_corte k

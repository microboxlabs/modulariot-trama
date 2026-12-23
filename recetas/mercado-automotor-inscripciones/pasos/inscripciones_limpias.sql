select
  make_date(cast("Año" as integer), cast("Mes" as integer), 1) as mes,
  upper(trim("Región")) as region,
  upper(trim("Segmento")) as segmento,
  upper(trim("Marca")) as marca,
  upper(trim("Modelo")) as modelo,
  upper(trim("Versión")) as version,
  list_contains(list_transform(string_split('{{marcas_propias}}', ','), lambda m: upper(trim(m))), upper(trim("Marca"))) as es_propia,
  cast(sum("Inscripciones") as bigint) as inscripciones
from inscripciones_archivo
group by all

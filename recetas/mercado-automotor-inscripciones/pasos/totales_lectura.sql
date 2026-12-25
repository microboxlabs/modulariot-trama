select
  make_date(cast("Año" as integer), cast("Mes" as integer), 1) as mes,
  count(*) as filas,
  cast(sum("Inscripciones") as bigint) as inscripciones,
  count(distinct "Región") as regiones,
  count(distinct "Marca") as marcas,
  count(distinct "Modelo") as modelos
from inscripciones_archivo
group by all

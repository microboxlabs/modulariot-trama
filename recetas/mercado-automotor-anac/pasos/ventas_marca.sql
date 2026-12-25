select
    cast(date_trunc('month', cast(periodo as date)) as date) as mes,
    trim(segmento) as segmento,
    upper(trim(marca)) as marca,
    sum(unidades)::bigint as unidades
from anac_mercado_archivo
where coalesce(trim(modelo), '') = ''
group by all

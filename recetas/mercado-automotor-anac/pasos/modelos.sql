with modelos as (
    select
        cast(date_trunc('month', cast(periodo as date)) as date) as mes,
        trim(segmento) as segmento,
        upper(trim(marca)) as marca,
        -- Drops the brand when the model name repeats it, at the start or inside.
        coalesce(nullif(trim(replace(' ' || upper(trim(modelo)) || ' ', ' ' || upper(trim(marca)) || ' ', ' ')), ''), upper(trim(modelo))) as modelo,
        sum(unidades)::bigint as unidades
    from anac_mercado_archivo
    where coalesce(trim(modelo), '') <> ''
    group by all
)
select
    mes,
    strftime(mes, '%Y-%m') as periodo,
    segmento,
    rank() over (partition by mes, segmento order by unidades desc) as puesto,
    marca,
    modelo,
    marca || ' ' || modelo as marca_modelo,
    list_contains(list_transform(string_split('{{marcas_propias}}', ','), lambda m: upper(trim(m))), marca) as es_propia,
    unidades
from modelos

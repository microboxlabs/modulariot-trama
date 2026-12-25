with niveles as (
    select mes, segmento, marca, unidades from anac_ventas_marca
    union all
    select mes, 'Total', marca, sum(unidades)::bigint from anac_ventas_marca group by mes, marca
),
-- A brand with no row in a month sold 0 units there: its share is 0, not missing.
completo as (
    select mes, segmento, marca, coalesce(n.unidades, 0) as unidades
    from (select distinct mes from niveles)
    cross join (select distinct segmento, marca from niveles)
    left join niveles n using (mes, segmento, marca)
),
cuotas as (
    select *,
        (sum(unidades) over (partition by mes, segmento))::bigint as unidades_segmento,
        100.0 * unidades / nullif(sum(unidades) over (partition by mes, segmento), 0) as participacion
    from completo
),
cambios as (
    select *,
        lag(participacion) over w as participacion_anterior,
        case when count(*) over (w rows between 3 preceding and 1 preceding) = 3
            then avg(participacion) over (w rows between 3 preceding and 1 preceding) end as promedio_3m
    from cuotas
    window w as (partition by segmento, marca order by mes)
)
select
    mes,
    strftime(mes, '%Y-%m') as periodo,
    segmento,
    marca,
    list_contains(list_transform(string_split('{{marcas_propias}}', ','), lambda m: upper(trim(m))), marca) as es_propia,
    unidades,
    unidades_segmento,
    participacion,
    -- Differences of the shares rounded to 1 decimal: a shown change equals the difference of the shown shares.
    round(round(participacion, 1) - round(participacion_anterior, 1), 1) as cambio_mes,
    promedio_3m,
    round(round(participacion, 1) - round(promedio_3m, 1), 1) as cambio_3m
from cambios

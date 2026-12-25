select cast(last_day(cast(m as date)) as date) as fecha, 'Cierre de mes' as tipo_fecha
from fecha_corte k, range(cast(date_trunc('month', date '{{desde}}') as timestamp), cast(k.corte as timestamp), interval 1 month) as t(m)
where last_day(cast(m as date)) < k.corte
union all
select corte, 'Corte' from fecha_corte
union all
select cast(corte - to_months(cast({{meses_comparacion}} as integer)) as date), 'Comparación' from fecha_corte

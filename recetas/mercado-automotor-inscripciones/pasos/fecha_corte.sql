with k as (
  select
    max(mes) as corte,
    cast(max(mes) - to_months(cast({{meses_ventana}} as integer) - 1) as date) as desde,
    cast(max(mes) - interval 12 month as date) as corte_anterior,
    cast(max(mes) - to_months(cast({{meses_ventana}} as integer) + 11) as date) as desde_anterior,
    cast(date_trunc('year', max(mes)) as date) as inicio_anio,
    cast(date_trunc('year', max(mes)) - interval 12 month as date) as inicio_anio_anterior
  from inscripciones_limpias
),
n as (
  select ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'] as meses
)
select
  k.*,
  case
    when k.desde = k.corte then n.meses[month(k.corte)] || ' ' || year(k.corte)
    when year(k.desde) = year(k.corte) then n.meses[month(k.desde)] || ' a ' || n.meses[month(k.corte)] || ' ' || year(k.corte)
    else n.meses[month(k.desde)] || ' ' || year(k.desde) || ' a ' || n.meses[month(k.corte)] || ' ' || year(k.corte)
  end as periodo,
  case
    when k.desde_anterior = k.corte_anterior then n.meses[month(k.corte_anterior)] || ' ' || year(k.corte_anterior)
    when year(k.desde_anterior) = year(k.corte_anterior) then n.meses[month(k.desde_anterior)] || ' a ' || n.meses[month(k.corte_anterior)] || ' ' || year(k.corte_anterior)
    else n.meses[month(k.desde_anterior)] || ' ' || year(k.desde_anterior) || ' a ' || n.meses[month(k.corte_anterior)] || ' ' || year(k.corte_anterior)
  end as periodo_anterior
from k
cross join n

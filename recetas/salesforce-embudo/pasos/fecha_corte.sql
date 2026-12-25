with t as (
  select max(LastModifiedDate) as m from oportunidades_sf
  union all
  select greatest(max(CreatedDate), max(FirstCallDateTime)) from prospectos_sf
),
k as (
  select max(m) as corte_hora from t
),
n as (
  select ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'] as meses
)
select
  k.corte_hora,
  cast(k.corte_hora as date) as corte,
  cast(date_trunc('quarter', k.corte_hora) as date) as inicio_trimestre,
  day(k.corte_hora) || ' ' || n.meses[month(k.corte_hora)] || ' ' || year(k.corte_hora) as corte_texto,
  '1 ' || n.meses[month(date_trunc('quarter', k.corte_hora))] || ' ' || year(k.corte_hora) as inicio_texto
from k, n

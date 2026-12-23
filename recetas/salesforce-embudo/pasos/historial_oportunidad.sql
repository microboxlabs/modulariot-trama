with cerradas as (
  select distinct etapa from oportunidades_limpias where cerrada and etapa is not null
)
select
  h.OpportunityId as oportunidad,
  bool_or(h.StageName = '{{etapa_prueba}}') as llego_prueba,
  bool_or(h.StageName = '{{etapa_cotizacion}}') as llego_cotizacion,
  count(*) filter (
    where h.PrevCloseDate is not null
      and h.CloseDate > h.PrevCloseDate
      and cast(h.CreatedDate as date) between k.inicio_trimestre and k.corte
      and h.StageName not in (select etapa from cerradas)
  ) as postergaciones,
  count(*) as cambios
from historial_sf h
cross join fecha_corte k
group by h.OpportunityId

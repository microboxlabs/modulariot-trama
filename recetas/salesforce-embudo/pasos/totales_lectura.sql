select
  'Oportunidades (Opportunity)' as objeto,
  count(*) as filas,
  cast(round(sum(Amount)) as bigint) as monto,
  cast(min(CreatedDate) as date) as primera,
  cast(max(CreatedDate) as date) as ultima
from oportunidades_sf
union all
select 'Historial de oportunidades (OpportunityHistory)', count(*), null, cast(min(CreatedDate) as date), cast(max(CreatedDate) as date)
from historial_sf
union all
select 'Prospectos (Lead)', count(*), null, cast(min(CreatedDate) as date), cast(max(CreatedDate) as date)
from prospectos_sf

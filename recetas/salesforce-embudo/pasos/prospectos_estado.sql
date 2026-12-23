select
  p.Id as prospecto,
  coalesce(nullif(trim(p.LeadSource), ''), 'Sin origen') as origen,
  coalesce(nullif(trim(p."PartnerAccount.Name"), ''), 'Sin concesionario') as concesionario,
  p.OwnerId as vendedor,
  p."Owner.Name" as nombre_vendedor,
  p.Status as estado,
  p.CreatedDate as creado,
  p.FirstCallDateTime as primera_llamada,
  epoch(p.FirstCallDateTime - p.CreatedDate) / 3600 as horas_primera_llamada,
  p.FirstCallDateTime is not null as llamado,
  coalesce(p.IsConverted, false) as convertido,
  p.ConvertedDate as fecha_conversion,
  case when p.FirstCallDateTime is null then epoch(k.corte_hora - p.CreatedDate) / 3600 end as horas_sin_llamar,
  coalesce(
    p.FirstCallDateTime is null
      and not coalesce(p.IsConverted, false)
      and coalesce(p.Status, '') <> '{{estado_descartado}}'
      and epoch(k.corte_hora - p.CreatedDate) / 3600 > {{horas_llamada}},
    false
  ) as sin_llamar,
  k.corte_hora
from prospectos_sf p
cross join fecha_corte k

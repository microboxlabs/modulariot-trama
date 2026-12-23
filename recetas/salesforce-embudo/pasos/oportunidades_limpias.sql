select
  Id as oportunidad,
  Name as nombre,
  coalesce(nullif(trim(Type), ''), 'Sin tipo') as tipo,
  coalesce(nullif(trim("PartnerAccount.Name"), ''), 'Venta directa') as concesionario,
  nullif(trim("PartnerAccount.BillingState"), '') as region,
  PartnerAccountId is not null as con_concesionario,
  OwnerId as vendedor,
  "Owner.Name" as nombre_vendedor,
  coalesce(nullif(trim(LeadSource), ''), 'Sin origen') as origen,
  StageName as etapa,
  Probability as probabilidad,
  coalesce(Amount, 0) as monto,
  cast(CreatedDate as date) as creada,
  CloseDate as fecha_cierre,
  coalesce(IsClosed, false) as cerrada,
  coalesce(IsWon, false) as ganada,
  LastStageChangeDate as ultimo_cambio_etapa
from oportunidades_sf

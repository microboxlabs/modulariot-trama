with k as (
  select corte from fecha_corte
),
pos as (
  select
    pedido,
    arg_min(planta, posicion) as planta,
    count(*) as posiciones,
    sum(cantidad_pedida) as cantidad_pedida,
    sum(cantidad_salida) as cantidad_entregada,
    bool_and(cantidad_salida >= cantidad_pedida) as completo,
    bool_and(cantidad_a_tiempo >= cantidad_pedida) as a_tiempo
  from posiciones_estado
  group by pedido
),
ent as (
  select pedido, min(entrega_creada) as primera_entrega, min(salida) as primera_salida, max(salida) as ultima_salida
  from salidas
  group by pedido
),
fac as (
  select
    f.pedido,
    sum(f.monto) as facturado,
    min(f.contabilizado) as facturado_el,
    coalesce(sum(f.monto) filter (where f.compensado <= k.corte), 0) as cobrado,
    case when bool_and(coalesce(f.compensado <= k.corte, false)) then max(f.compensado) end as cobrado_el
  from partidas_limpias f
  cross join k
  where f.es_factura and f.pedido is not null
  group by f.pedido
)
select
  p.pedido,
  p.cliente,
  c.CustomerName as cliente_nombre,
  pos.planta,
  p.creado,
  p.fecha_pedida,
  strftime(p.fecha_pedida, '%Y') || '-T' || quarter(p.fecha_pedida) as trimestre,
  cast(date_trunc('quarter', p.fecha_pedida) as date) as inicio_trimestre,
  p.monto_neto,
  p.moneda,
  p.estado_credito,
  case p.estado_credito
    when 'A' then 'Aprobado'
    when 'B' then 'Retenido'
    when 'C' then 'Aprobado en parte'
    when 'D' then 'Liberado por crédito'
    else 'Sin revisión'
  end as credito,
  p.estado_credito = 'B' as retenido,
  case when p.estado_credito = 'B' then date_diff('day', p.creado, k.corte) end as dias_retenido,
  p.estado_credito = 'B' and date_diff('day', p.creado, k.corte) > {{dias_retencion}} as retencion_critica,
  {{dias_retencion}} as dias_limite_retencion,
  pos.posiciones,
  pos.cantidad_pedida,
  pos.cantidad_entregada,
  e.primera_entrega,
  date_diff('day', p.creado, e.primera_entrega) as dias_a_primera_entrega,
  e.primera_salida,
  e.ultima_salida,
  p.fecha_pedida + cast({{tolerancia_dias}} as integer) < k.corte as evaluable,
  evaluable and pos.a_tiempo as otif,
  case
    when not evaluable then 'Por vencer'
    when pos.a_tiempo then 'Completo y a tiempo'
    when p.estado_credito = 'B' then 'Retenido por crédito'
    when pos.cantidad_entregada = 0 then 'Sin salida'
    when not pos.completo then 'Incompleto'
    else 'Completo con atraso'
  end as resultado,
  f.facturado,
  f.facturado_el,
  f.cobrado,
  f.cobrado_el,
  date_diff('day', p.creado, f.cobrado_el) as dias_pedido_a_cobro,
  k.corte
from pedidos_limpios p
cross join k
join pos on pos.pedido = p.pedido
left join ent e on e.pedido = p.pedido
left join fac f on f.pedido = p.pedido
left join clientes_sap c on c.Customer = p.cliente

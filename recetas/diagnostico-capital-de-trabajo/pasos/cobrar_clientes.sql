with abiertas as (
  select p.cuenta, p.saldo, date_diff('day', p.vencimiento, k.corte) as dias_vencido
  from partidas p
  cross join fecha_corte k
  where p.tipo_cuenta = 'D' and p.contabilizado <= k.corte and (p.compensado is null or p.compensado > k.corte)
)
select
  a.cuenta as cliente,
  c.CustomerName as cliente_nombre,
  count(*) as documentos,
  sum(a.saldo) as saldo,
  coalesce(sum(a.saldo) filter (where a.dias_vencido <= 0), 0) as por_vencer,
  coalesce(sum(a.saldo) filter (where a.dias_vencido between 1 and 30), 0) as vencido_1_30,
  coalesce(sum(a.saldo) filter (where a.dias_vencido between 31 and 90), 0) as vencido_31_90,
  coalesce(sum(a.saldo) filter (where a.dias_vencido > 90), 0) as vencido_mas_90,
  greatest(max(a.dias_vencido), 0) as dias_max_vencido
from abiertas a
left join clientes_sap c on c.Customer = a.cuenta
group by a.cuenta, c.CustomerName

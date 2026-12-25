select
  v.region,
  count(*) as pedidos,
  sum(v.monto) as monto,
  any_value(m.meta) as meta
from pedidos_cruzados v
left join metas_region m on m.region = v.region
group by v.region

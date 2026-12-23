with existencias as (
  select centro, material, coalesce(lote, '') as lote_clave, sum(cantidad) as en_stock, any_value(precio) as precio
  from movimientos
  group by all
  having sum(cantidad) > 0
),
entradas as (
  select centro, material, coalesce(lote, '') as lote_clave, fecha, sum(cantidad) as recibido
  from movimientos
  where cantidad > 0
  group by all
),
capas as (
  select
    e.*,
    x.en_stock,
    x.precio,
    sum(e.recibido) over (partition by e.centro, e.material, e.lote_clave order by e.fecha desc
                          rows between unbounded preceding and current row) - e.recibido as recibido_despues
  from entradas e
  join existencias x using (centro, material, lote_clave)
)
select
  c.centro,
  c.material,
  d.ProductDescription as descripcion,
  nullif(c.lote_clave, '') as lote,
  c.fecha as fecha_entrada,
  date_diff('day', c.fecha, k.corte) as dias_en_stock,
  least(c.recibido, c.en_stock - c.recibido_despues) as cantidad,
  cantidad * c.precio as valor,
  case
    when dias_en_stock <= 30 then '0 a 30 días'
    when dias_en_stock <= 60 then '31 a 60 días'
    when dias_en_stock <= 90 then '61 a 90 días'
    when dias_en_stock <= 120 then '91 a 120 días'
    else 'Más de 120 días'
  end as tramo,
  case
    when dias_en_stock <= 30 then 1
    when dias_en_stock <= 60 then 2
    when dias_en_stock <= 90 then 3
    when dias_en_stock <= 120 then 4
    else 5
  end as orden_tramo,
  dias_en_stock > {{dias_antiguedad}} as antiguo
from capas c
cross join fecha_corte k
left join descripciones_sap d on d.Product = c.material
where c.en_stock - c.recibido_despues > 0

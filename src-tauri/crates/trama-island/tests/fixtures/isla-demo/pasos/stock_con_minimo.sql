select
  s.producto,
  s.nombre,
  s.stock,
  m.minimo
from stock_bodega s
left join minimos m on m.producto = s.producto

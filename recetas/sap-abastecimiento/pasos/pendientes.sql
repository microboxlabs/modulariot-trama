select
  p.pedido,
  p.posicion,
  p.proveedor,
  s.SupplierName as proveedor_nombre,
  p.fecha_pedido,
  p.centro,
  p.material,
  p.texto,
  p.cantidad,
  coalesce(e.cantidad_recibida, 0) as cantidad_recibida,
  p.cantidad - coalesce(e.cantidad_recibida, 0) as cantidad_pendiente,
  (p.cantidad - coalesce(e.cantidad_recibida, 0)) * p.precio_unitario as valor_pendiente,
  r.fecha_prevista,
  date_diff('day', r.fecha_prevista, k.corte) as dias_atraso,
  coalesce(date_diff('day', r.fecha_prevista, k.corte) > {{tolerancia_dias}}, false) as vencida
from posiciones_pedido p
left join entradas_pedido e using (pedido, posicion)
left join repartos r using (pedido, posicion)
cross join fecha_corte k
left join proveedores_sap s on s.Supplier = p.proveedor
where p.espera_entrada
  and not p.entrega_completa
  and coalesce(e.cantidad_recibida, 0) < p.cantidad

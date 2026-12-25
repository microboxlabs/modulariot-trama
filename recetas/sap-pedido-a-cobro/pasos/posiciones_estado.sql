select
  p.pedido,
  i.SalesOrderItem as posicion,
  i.Material as material,
  i.ProductionPlant as planta,
  i.RequestedQuantity as cantidad_pedida,
  coalesce(sum(s.cantidad) filter (where s.salida is not null), 0) as cantidad_salida,
  coalesce(sum(s.cantidad) filter (where s.salida <= p.fecha_pedida + cast({{tolerancia_dias}} as integer)), 0) as cantidad_a_tiempo
from posiciones_sap i
join pedidos_limpios p on p.pedido = i.SalesOrder
left join salidas s on s.pedido = i.SalesOrder and s.posicion = i.SalesOrderItem
where coalesce(i.SalesDocumentRjcnReason, '') = ''
group by p.pedido, i.SalesOrderItem, i.Material, i.ProductionPlant, i.RequestedQuantity

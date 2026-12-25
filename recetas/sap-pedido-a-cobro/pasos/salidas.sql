select
  i.ReferenceSDDocument as pedido,
  i.ReferenceSDDocumentItem as posicion,
  i.DeliveryDocument as entrega,
  cast(h.CreationDate as date) as entrega_creada,
  case when h.OverallGoodsMovementStatus = 'C' then cast(h.ActualGoodsMovementDate as date) end as salida,
  i.ActualDeliveryQuantity as cantidad
from entrega_posiciones_sap i
join entregas_sap h on h.DeliveryDocument = i.DeliveryDocument

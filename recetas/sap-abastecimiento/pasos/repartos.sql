select
  PurchasingDocument as pedido,
  PurchasingDocumentItem as posicion,
  max(ScheduleLineDeliveryDate) as fecha_prevista,
  sum(ScheduleLineOrderQuantity) as cantidad_prevista
from repartos_sap
group by PurchasingDocument, PurchasingDocumentItem

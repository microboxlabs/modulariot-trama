select
  i.PurchaseOrder as pedido,
  i.PurchaseOrderItem as posicion,
  min(h.PostingDate) as primera_entrada,
  arg_min(i.MaterialDocument || '/' || i.MaterialDocumentYear, h.PostingDate) as documento_entrada,
  count(distinct i.MaterialDocument || '/' || i.MaterialDocumentYear) as entradas,
  sum(i.QuantityInBaseUnit) as cantidad_recibida
from posiciones_material_sap i
join cabeceras_material_sap h using (MaterialDocumentYear, MaterialDocument)
where coalesce(i.PurchaseOrder, '') <> ''
  and not coalesce(i.GoodsMovementIsCancelled, false)
group by i.PurchaseOrder, i.PurchaseOrderItem

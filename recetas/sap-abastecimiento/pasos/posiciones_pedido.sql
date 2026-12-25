select
  p.PurchaseOrder as pedido,
  i.PurchaseOrderItem as posicion,
  p.Supplier as proveedor,
  p.PurchasingGroup as grupo_compras,
  p.CreationDate as creado,
  p.PurchaseOrderDate as fecha_pedido,
  nullif(i.Material, '') as material,
  i.PurchaseOrderItemText as texto,
  i.Plant as centro,
  i.OrderQuantity as cantidad,
  i.DocumentCurrency as moneda,
  i.NetPriceAmount / nullif(i.NetPriceQuantity, 0) as precio_unitario,
  i.OrderQuantity * i.NetPriceAmount / nullif(i.NetPriceQuantity, 0) as valor_neto,
  i.GoodsReceiptIsExpected as espera_entrada,
  coalesce(i.IsCompletelyDelivered, false) as entrega_completa
from posiciones_pedido_sap i
join pedidos_sap p using (PurchaseOrder)
where coalesce(p.PurchasingDocumentDeletionCode, '') <> 'L'
  and coalesce(i.PurchasingDocumentDeletionCode, '') <> 'L'

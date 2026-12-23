select
  h.PostingDate as fecha,
  i.Plant as centro,
  i.Material as material,
  nullif(i.Batch, '') as lote,
  i.GoodsMovementType as clase_movimiento,
  case i.DebitCreditCode when 'S' then i.QuantityInBaseUnit else -i.QuantityInBaseUnit end as cantidad,
  case v.InventoryValuationProcedure when 'S' then v.StandardPrice else v.MovingAveragePrice end / nullif(v.PriceUnitQty, 0) as precio,
  cantidad * precio as valor,
  i.GoodsMovementType in ('601', '602') as salida_venta
from posiciones_material_sap i
join cabeceras_material_sap h using (MaterialDocumentYear, MaterialDocument)
left join valoracion_sap v
  on v.Product = i.Material and v.ValuationArea = i.Plant and coalesce(v.ValuationType, '') = ''
where i.GoodsMovementType not in ('103', '104', '124')

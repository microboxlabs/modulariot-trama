select greatest(
  (select max(CreationDate) from pedidos_sap),
  (select max(PostingDate) from facturas_sap),
  (select max(PostingDate) from cabeceras_material_sap)
) as corte

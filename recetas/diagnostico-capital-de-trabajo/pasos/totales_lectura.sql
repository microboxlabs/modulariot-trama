select
  case FinancialAccountType when 'D' then 'Partidas de clientes ' else 'Partidas de proveedores ' end || AccountingDocumentType as fuente,
  'API_OPLACCTGDOCITEMCUBE_SRV/A_OperationalAcctgDocItemCube' as entidad,
  'PostingDate' as campo_fecha,
  cast(date_trunc('month', PostingDate) as date) as mes,
  count(*) as filas,
  sum(AmountInCompanyCodeCurrency) as total,
  'AmountInCompanyCodeCurrency' as campo_total
from partidas_sap
group by all
union all
select 'Documentos de material', 'API_MATERIAL_DOCUMENT_SRV/A_MaterialDocumentHeader', 'PostingDate',
  cast(date_trunc('month', PostingDate) as date), count(*), null, null
from cabeceras_material_sap
group by all
union all
select 'Posiciones de material, clase ' || i.GoodsMovementType, 'API_MATERIAL_DOCUMENT_SRV/A_MaterialDocumentItem', 'PostingDate de la cabecera',
  cast(date_trunc('month', h.PostingDate) as date), count(*), sum(i.QuantityInBaseUnit), 'QuantityInBaseUnit'
from posiciones_material_sap i
join cabeceras_material_sap h using (MaterialDocumentYear, MaterialDocument)
group by all
union all
select 'Valoración de productos', 'API_PRODUCT_SRV/A_ProductValuation', null, null, count(*), null, null
from valoracion_sap
union all
select 'Descripciones de productos', 'API_PRODUCT_SRV/A_ProductDescription', null, null, count(*), null, null
from descripciones_sap
union all
select 'Clientes', 'API_BUSINESS_PARTNER/A_Customer', null, null, count(*), null, null
from clientes_sap
union all
select 'Proveedores', 'API_BUSINESS_PARTNER/A_Supplier', null, null, count(*), null, null
from proveedores_sap

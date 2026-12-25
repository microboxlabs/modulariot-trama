select
  AccountingDocument as documento,
  FiscalYear as ejercicio,
  AccountingDocumentItem as posicion,
  AccountingDocumentType as clase,
  Customer as cliente,
  PostingDate as contabilizado,
  NetDueDate as vencimiento,
  ClearingDate as compensado,
  AmountInCompanyCodeCurrency as monto,
  ReferenceDocumentType = 'VBRK' as es_factura,
  nullif(BillingDocument, '') as factura,
  nullif(SalesDocument, '') as pedido
from partidas_sap

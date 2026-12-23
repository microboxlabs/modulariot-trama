select
  FinancialAccountType as tipo_cuenta,
  case FinancialAccountType when 'D' then Customer else Supplier end as cuenta,
  AccountingDocument as documento,
  FiscalYear as ejercicio,
  AccountingDocumentItem as posicion,
  AccountingDocumentType as clase,
  FinancialAccountType = 'D' and ReferenceDocumentType = 'VBRK' as factura_venta,
  FinancialAccountType = 'K' and AmountInCompanyCodeCurrency < 0 as factura_proveedor,
  PostingDate as contabilizado,
  NetDueDate as vencimiento,
  ClearingDate as compensado,
  case FinancialAccountType when 'D' then AmountInCompanyCodeCurrency else -AmountInCompanyCodeCurrency end as saldo
from partidas_sap

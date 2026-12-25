"""Schemas of the simulated systems (contract 3) and row builders that fill every declared field."""

from __future__ import annotations


def S(n):
    return {"type": "Edm.String", "maxLength": n}


DATE = {"type": "Edm.DateTime", "displayFormat": "Date"}
DT7 = {"type": "Edm.DateTime", "precision": 7}
BOOL = {"type": "Edm.Boolean"}


def DEC(p, s):
    return {"type": "Edm.Decimal", "precision": p, "scale": s}


SAP = {
    "API_SALES_ORDER_SRV": {
        "A_SalesOrder": ("A_SalesOrderType", ["SalesOrder"], {
            "SalesOrder": S(10), "SalesOrderType": S(4), "SalesOrganization": S(4), "DistributionChannel": S(2),
            "OrganizationDivision": S(2), "SoldToParty": S(10), "CreationDate": DATE, "SalesOrderDate": DATE,
            "PurchaseOrderByCustomer": S(35), "TotalNetAmount": DEC(16, 3), "TransactionCurrency": S(5),
            "RequestedDeliveryDate": DATE, "CustomerPaymentTerms": S(4), "OverallSDProcessStatus": S(1),
            "OverallTotalDeliveryStatus": S(1), "TotalCreditCheckStatus": S(1), "DeliveryBlockReason": S(2),
            "HeaderBillingBlockReason": S(2), "OverallSDDocumentRejectionSts": S(1), "LastChangeDate": DATE}),
        "A_SalesOrderItem": ("A_SalesOrderItemType", ["SalesOrder", "SalesOrderItem"], {
            "SalesOrder": S(10), "SalesOrderItem": S(6), "SalesOrderItemCategory": S(4), "SalesOrderItemText": S(40),
            "Material": S(40), "RequestedQuantity": DEC(15, 3), "RequestedQuantityUnit": S(3), "NetAmount": DEC(16, 3),
            "TransactionCurrency": S(5), "MaterialGroup": S(9), "ProductionPlant": S(4), "SDProcessStatus": S(1),
            "DeliveryStatus": S(1), "SalesDocumentRjcnReason": S(2)}),
    },
    "API_OUTBOUND_DELIVERY_SRV;v=0002": {
        "A_OutbDeliveryHeader": ("A_OutbDeliveryHeaderType", ["DeliveryDocument"], {
            "DeliveryDocument": S(10), "DeliveryDocumentType": S(4), "CreationDate": DT7, "DeliveryDate": DT7,
            "PlannedGoodsIssueDate": DT7, "ActualGoodsMovementDate": DT7, "ProofOfDeliveryDate": DT7,
            "ShippingPoint": S(4), "SoldToParty": S(10), "ShipToParty": S(10), "SalesOrganization": S(4),
            "OverallGoodsMovementStatus": S(1), "OverallSDProcessStatus": S(1)}),
        "A_OutbDeliveryItem": ("A_OutbDeliveryItemType", ["DeliveryDocument", "DeliveryDocumentItem"], {
            "DeliveryDocument": S(10), "DeliveryDocumentItem": S(6), "DeliveryDocumentItemCategory": S(4),
            "Material": S(40), "Plant": S(4), "StorageLocation": S(4), "Batch": S(10),
            "ActualDeliveryQuantity": DEC(13, 3), "DeliveryQuantityUnit": S(3), "ReferenceSDDocument": S(10),
            "ReferenceSDDocumentItem": S(6), "GoodsMovementStatus": S(1)}),
    },
    "API_BILLING_DOCUMENT_SRV": {
        "A_BillingDocument": ("A_BillingDocumentType", ["BillingDocument"], {
            "BillingDocument": S(10), "BillingDocumentType": S(4), "BillingDocumentDate": DATE, "CreationDate": DATE,
            "SalesOrganization": S(4), "DistributionChannel": S(2), "SoldToParty": S(10), "PayerParty": S(10),
            "TotalNetAmount": DEC(16, 3), "TaxAmount": DEC(14, 3), "TotalGrossAmount": DEC(17, 3),
            "TransactionCurrency": S(5), "CustomerPaymentTerms": S(4), "CompanyCode": S(4), "FiscalYear": S(4),
            "AccountingDocument": S(10), "BillingDocumentIsCancelled": BOOL}),
        "A_BillingDocumentItem": ("A_BillingDocumentItemType", ["BillingDocument", "BillingDocumentItem"], {
            "BillingDocument": S(10), "BillingDocumentItem": S(6), "Material": S(40), "BillingQuantity": DEC(13, 3),
            "BillingQuantityUnit": S(3), "NetAmount": DEC(16, 3), "TaxAmount": DEC(14, 3), "CostAmount": DEC(14, 3),
            "TransactionCurrency": S(5), "Plant": S(4), "MaterialGroup": S(9), "SalesDocument": S(10),
            "SalesDocumentItem": S(6), "ReferenceSDDocument": S(10), "ReferenceSDDocumentItem": S(6)}),
    },
    "API_OPLACCTGDOCITEMCUBE_SRV": {
        "A_OperationalAcctgDocItemCube": ("A_OperationalAcctgDocItemCubeType",
                                          ["CompanyCode", "FiscalYear", "AccountingDocument", "AccountingDocumentItem"], {
            "CompanyCode": S(4), "FiscalYear": S(4), "AccountingDocument": S(10), "AccountingDocumentItem": S(3),
            "AccountingDocumentType": S(2), "FinancialAccountType": S(1), "Customer": S(10), "Supplier": S(10),
            "PostingDate": DATE, "DocumentDate": DATE, "NetDueDate": DATE, "ClearingDate": DATE,
            "ClearingAccountingDocument": S(10), "IsCleared": BOOL, "AmountInCompanyCodeCurrency": DEC(24, 3),
            "CompanyCodeCurrency": S(5), "DebitCreditCode": S(1), "PaymentTerms": S(4), "AssignmentReference": S(18),
            "DocumentReferenceID": S(16), "SpecialGLCode": S(1), "BillingDocument": S(10), "SalesDocument": S(10),
            "OriginalReferenceDocument": S(20), "ReferenceDocumentType": S(5), "PurchasingDocument": S(10),
            "PurchasingDocumentItem": S(5), "InvoiceReference": S(10)}),
    },
    "API_BUSINESS_PARTNER": {
        "A_Customer": ("A_CustomerType", ["Customer"], {
            "Customer": S(10), "CustomerName": S(80), "CustomerFullName": S(220), "CustomerAccountGroup": S(4),
            "CreationDate": DATE, "OrderIsBlockedForCustomer": S(2), "DeliveryIsBlocked": S(2), "Industry": S(4),
            "CustomerClassification": S(2)}),
        "A_CustomerSalesArea": ("A_CustomerSalesAreaType", ["Customer", "SalesOrganization", "DistributionChannel", "Division"], {
            "Customer": S(10), "SalesOrganization": S(4), "DistributionChannel": S(2), "Division": S(2),
            "CustomerGroup": S(2), "CustomerPaymentTerms": S(4)}),
        "A_BusinessPartnerAddress": ("A_BusinessPartnerAddressType", ["BusinessPartner", "AddressID"], {
            "BusinessPartner": S(10), "AddressID": S(10), "Country": S(3), "Region": S(3), "CityName": S(40)}),
        "A_Supplier": ("A_SupplierType", ["Supplier"], {
            "Supplier": S(10), "SupplierName": S(80), "SupplierAccountGroup": S(4), "CreationDate": DATE,
            "SupplierCorporateGroup": S(10), "PaymentIsBlockedForSupplier": BOOL, "PostingIsBlocked": BOOL}),
        "A_SupplierPurchasingOrg": ("A_SupplierPurchasingOrgType", ["Supplier", "PurchasingOrganization"], {
            "Supplier": S(10), "PurchasingOrganization": S(4), "PurchasingGroup": S(3), "PaymentTerms": S(4),
            "PurchaseOrderCurrency": S(5)}),
    },
    "API_PRODUCT_SRV": {
        "A_Product": ("A_ProductType", ["Product"], {
            "Product": S(40), "ProductType": S(4), "ProductGroup": S(9), "BaseUnit": S(3), "Brand": S(4),
            "ProductHierarchy": S(18), "Division": S(2), "CreationDate": DATE, "IsMarkedForDeletion": BOOL,
            "IsBatchManagementRequired": BOOL}),
        "A_ProductDescription": ("A_ProductDescriptionType", ["Product", "Language"], {
            "Product": S(40), "Language": S(2), "ProductDescription": S(40)}),
        "A_ProductValuation": ("A_ProductValuationType", ["Product", "ValuationArea", "ValuationType"], {
            "Product": S(40), "ValuationArea": S(4), "ValuationType": S(10), "ValuationClass": S(4),
            "InventoryValuationProcedure": S(1), "StandardPrice": DEC(12, 3), "MovingAveragePrice": DEC(12, 3),
            "PriceUnitQty": DEC(5, 0), "Currency": S(5), "BaseUnit": S(3)}),
    },
    "API_MATERIAL_DOCUMENT_SRV": {
        "A_MaterialDocumentHeader": ("A_MaterialDocumentHeaderType", ["MaterialDocumentYear", "MaterialDocument"], {
            "MaterialDocumentYear": S(4), "MaterialDocument": S(10), "InventoryTransactionType": S(2),
            "GoodsMovementCode": S(2), "ReferenceDocument": S(16), "PostingDate": DATE, "DocumentDate": DATE,
            "CreationDate": DATE}),
        "A_MaterialDocumentItem": ("A_MaterialDocumentItemType", ["MaterialDocumentYear", "MaterialDocument", "MaterialDocumentItem"], {
            "MaterialDocumentYear": S(4), "MaterialDocument": S(10), "MaterialDocumentItem": S(4), "Material": S(40),
            "Plant": S(4), "StorageLocation": S(4), "Batch": S(10), "GoodsMovementType": S(3), "DebitCreditCode": S(1),
            "QuantityInBaseUnit": DEC(13, 3), "MaterialBaseUnit": S(3), "CompanyCodeCurrency": S(5),
            "PurchaseOrder": S(10), "PurchaseOrderItem": S(5), "Delivery": S(10), "DeliveryItem": S(6),
            "SalesOrder": S(10), "SalesOrderItem": S(6), "Supplier": S(10), "Customer": S(10),
            "CostCenter": S(10), "GLAccount": S(10), "GoodsMovementIsCancelled": BOOL}),
    },
    "API_PURCHASEORDER_PROCESS_SRV": {
        "A_PurchaseOrder": ("A_PurchaseOrderType", ["PurchaseOrder"], {
            "PurchaseOrder": S(10), "CompanyCode": S(4), "PurchaseOrderType": S(4), "PurchasingDocumentDeletionCode": S(1),
            "PurchasingProcessingStatus": S(2), "CreatedByUser": S(12), "CreationDate": DATE, "Supplier": S(10),
            "PurchasingOrganization": S(4), "PurchasingGroup": S(3), "PurchaseOrderDate": DATE, "DocumentCurrency": S(5),
            "PaymentTerms": S(4), "NetPaymentDays": DEC(3, 0), "IncotermsClassification": S(3)}),
        "A_PurchaseOrderItem": ("A_PurchaseOrderItemType", ["PurchaseOrder", "PurchaseOrderItem"], {
            "PurchaseOrder": S(10), "PurchaseOrderItem": S(5), "PurchaseOrderItemText": S(40), "Material": S(40),
            "MaterialGroup": S(9), "Plant": S(4), "StorageLocation": S(4), "OrderQuantity": DEC(13, 3),
            "PurchaseOrderQuantityUnit": S(3), "NetPriceAmount": DEC(12, 3), "NetPriceQuantity": DEC(5, 0),
            "DocumentCurrency": S(5), "PurchaseOrderItemCategory": S(1), "AccountAssignmentCategory": S(1),
            "ProductType": S(2), "IsCompletelyDelivered": BOOL, "IsFinallyInvoiced": BOOL, "GoodsReceiptIsExpected": BOOL,
            "InvoiceIsExpected": BOOL, "InvoiceIsGoodsReceiptBased": BOOL, "PurchasingDocumentDeletionCode": S(1)}),
        "A_PurchaseOrderScheduleLine": ("A_PurchaseOrderScheduleLineType", ["PurchasingDocument", "PurchasingDocumentItem", "ScheduleLine"], {
            "PurchasingDocument": S(10), "PurchasingDocumentItem": S(5), "ScheduleLine": S(4), "ScheduleLineDeliveryDate": DATE,
            "SchedLineStscDeliveryDate": DATE, "ScheduleLineOrderQuantity": DEC(13, 3), "ScheduleLineCommittedQuantity": DEC(13, 3),
            "PurchaseOrderQuantityUnit": S(3)}),
    },
    "API_SUPPLIERINVOICE_PROCESS_SRV": {
        "A_SupplierInvoice": ("A_SupplierInvoiceType", ["SupplierInvoice", "FiscalYear"], {
            "SupplierInvoice": S(10), "FiscalYear": S(4), "CompanyCode": S(4), "DocumentDate": DATE, "PostingDate": DATE,
            "InvoiceReceiptDate": DATE, "SupplierInvoiceIDByInvcgParty": S(16), "InvoicingParty": S(10), "DocumentCurrency": S(5),
            "InvoiceGrossAmount": DEC(14, 3), "PaymentTerms": S(4), "DueCalculationBaseDate": DATE, "NetPaymentDays": DEC(3, 0),
            "PaymentBlockingReason": S(1), "AccountingDocumentType": S(2), "SupplierInvoiceStatus": S(1),
            "SupplierInvoiceIsCreditMemo": S(1), "IsReversal": BOOL, "IsReversed": BOOL, "ReverseDocument": S(10),
            "DocumentHeaderText": S(25), "SupplierInvoiceOrigin": S(1)}),
        "A_SuplrInvcItemPurOrdRef": ("A_SuplrInvcItemPurOrdRefType", ["SupplierInvoice", "FiscalYear", "SupplierInvoiceItem"], {
            "SupplierInvoice": S(10), "FiscalYear": S(4), "SupplierInvoiceItem": S(6), "PurchaseOrder": S(10),
            "PurchaseOrderItem": S(5), "Plant": S(4), "ReferenceDocument": S(10), "ReferenceDocumentFiscalYear": S(4),
            "ReferenceDocumentItem": S(4), "IsSubsequentDebitCredit": S(1), "TaxCode": S(2), "DocumentCurrency": S(5),
            "SupplierInvoiceItemAmount": DEC(14, 3), "PurchaseOrderQuantityUnit": S(3), "QuantityInPurchaseOrderUnit": DEC(13, 3),
            "SupplierInvoiceItemText": S(50), "IsFinallyInvoiced": BOOL}),
    },
}


def sap_schema():
    out = {"services": {}}
    for service, sets in SAP.items():
        out["services"][service] = {"version": 2, "entitySets": {
            name: {"entityType": etype, "keys": keys, "properties": props} for name, (etype, keys, props) in sets.items()}}
    return out


def sap_row(service, entity_set, values):
    props = SAP[service][entity_set][2]
    unknown = set(values) - set(props)
    if unknown:
        raise KeyError(f"{service}/{entity_set}: {sorted(unknown)}")
    row = {}
    for name, p in props.items():
        if name in values:
            row[name] = values[name]
        elif p["type"] == "Edm.String":
            row[name] = ""
        elif p["type"] == "Edm.Boolean":
            row[name] = False
        elif p["type"] == "Edm.Decimal":
            row[name] = 0
        else:
            row[name] = None
    return row


# ---------------------------------------------------------------- Salesforce


def F(t, label, **extra):
    return {"type": t, "label": label, **extra}


def REF(to, rel, label):
    return {"type": "reference", "label": label, "referenceTo": to, "relationshipName": rel}


def PICK(label, values):
    return {"type": "picklist", "label": label, "picklistValues": values}


STAGES = ["Prospección", "Prueba de manejo", "Cotización", "Negociación", "Cerrada ganada", "Cerrada perdida"]
LEAD_SOURCES = ["Web", "Showroom", "Campaña digital", "Referido", "Evento", "Teléfono", "Venta directa"]
LEAD_STATUS = ["Nuevo", "Contactado", "Calificado", "Descartado", "Convertido"]

SALESFORCE = {
    "User": ("Usuario", {
        "Id": F("id", "Id. de usuario"), "Name": F("string", "Nombre completo"), "FirstName": F("string", "Nombre"),
        "LastName": F("string", "Apellidos"), "Username": F("string", "Nombre de usuario"), "Email": F("email", "Correo electrónico"),
        "IsActive": F("boolean", "Activo"), "Title": F("string", "Cargo"), "Department": F("string", "Departamento"),
        "CompanyName": F("string", "Nombre de la empresa"), "AccountId": REF("Account", "Account", "Id. de cuenta"),
        "UserType": PICK("Tipo de usuario", ["Standard", "PowerPartner"]), "CreatedDate": F("datetime", "Fecha de creación"),
        "ManagerId": REF("User", "Manager", "Id. de gerente")}),
    "Account": ("Cuenta", {
        "Id": F("id", "Id. de cuenta"), "Name": F("string", "Nombre de la cuenta"),
        "Type": PICK("Tipo", ["Concesionario", "Flota", "Particular"]), "AccountNumber": F("string", "Número de cuenta"),
        "BillingState": F("string", "Región de facturación"), "BillingCity": F("string", "Ciudad de facturación"),
        "BillingCountry": F("string", "País de facturación"), "Industry": PICK("Sector", []),
        "OwnerId": REF("User", "Owner", "Propietario"), "CreatedDate": F("datetime", "Fecha de creación"),
        "IsPartner": F("boolean", "Socio"), "ParentId": REF("Account", "Parent", "Cuenta principal")}),
    "Lead": ("Candidato", {
        "Id": F("id", "Id. de candidato"), "FirstName": F("string", "Nombre"), "LastName": F("string", "Apellidos"),
        "Name": F("string", "Nombre completo"), "Company": F("string", "Compañía"),
        "Status": PICK("Estado", LEAD_STATUS), "LeadSource": PICK("Origen del candidato", LEAD_SOURCES),
        "IsConverted": F("boolean", "Convertido"), "ConvertedDate": F("date", "Fecha de conversión"),
        "ConvertedOpportunityId": REF("Opportunity", "ConvertedOpportunity", "Oportunidad convertida"),
        "ConvertedAccountId": REF("Account", "ConvertedAccount", "Cuenta convertida"),
        "CreatedDate": F("datetime", "Fecha de creación"), "OwnerId": REF("User", "Owner", "Propietario"),
        "State": F("string", "Región"), "City": F("string", "Ciudad"), "Country": F("string", "País"),
        "Email": F("email", "Correo electrónico"), "Rating": PICK("Calificación", ["Caliente", "Tibio", "Frío"]),
        "PartnerAccountId": REF("Account", "PartnerAccount", "Cuenta de socio"),
        "FirstCallDateTime": F("datetime", "Fecha y hora de primera llamada"),
        "FirstEmailDateTime": F("datetime", "Fecha y hora del primer correo"),
        "LastActivityDate": F("date", "Fecha de última actividad")}),
    "Opportunity": ("Oportunidad", {
        "Id": F("id", "Id. de oportunidad"), "Name": F("string", "Nombre de la oportunidad"),
        "AccountId": REF("Account", "Account", "Cuenta"), "OwnerId": REF("User", "Owner", "Propietario"),
        "StageName": PICK("Etapa", STAGES), "Amount": F("currency", "Importe"), "CloseDate": F("date", "Fecha de cierre"),
        "CreatedDate": F("datetime", "Fecha de creación"), "IsClosed": F("boolean", "Cerrada"), "IsWon": F("boolean", "Ganada"),
        "LeadSource": PICK("Origen del candidato", LEAD_SOURCES), "Probability": F("percent", "Probabilidad (%)"),
        "ForecastCategoryName": PICK("Categoría de pronóstico", ["Pipeline", "Best Case", "Commit", "Closed", "Omitted"]),
        "Type": PICK("Tipo", ["Particular", "Flota"]), "CampaignId": REF("Campaign", "Campaign", "Campaña"),
        "PartnerAccountId": REF("Account", "PartnerAccount", "Cuenta de socio"),
        "Pricebook2Id": REF("Pricebook2", "Pricebook2", "Lista de precios"),
        "LastStageChangeDate": F("datetime", "Fecha del último cambio de etapa"), "PushCount": F("int", "Número de aplazamientos"),
        "HasOpportunityLineItem": F("boolean", "Tiene productos"), "LastModifiedDate": F("datetime", "Fecha de última modificación")}),
    "OpportunityHistory": ("Historial de oportunidad", {
        "Id": F("id", "Id. de historial"), "OpportunityId": REF("Opportunity", "Opportunity", "Oportunidad"),
        "CreatedDate": F("datetime", "Fecha de creación"), "CreatedById": REF("User", "CreatedBy", "Creado por"),
        "StageName": PICK("Etapa", STAGES), "Amount": F("currency", "Importe"), "ExpectedRevenue": F("currency", "Ingresos esperados"),
        "CloseDate": F("date", "Fecha de cierre"), "Probability": F("percent", "Probabilidad (%)"),
        "ForecastCategory": PICK("Categoría de pronóstico", ["Pipeline", "BestCase", "Forecast", "Closed", "Omitted"]),
        "PrevAmount": F("currency", "Importe anterior"), "PrevCloseDate": F("date", "Fecha de cierre anterior")}),
    "Product2": ("Producto", {
        "Id": F("id", "Id. de producto"), "Name": F("string", "Nombre del producto"), "ProductCode": F("string", "Código de producto"),
        "Family": PICK("Familia de productos", ["Orvik", "Taruka", "Mirlo"]), "IsActive": F("boolean", "Activo"),
        "Description": F("textarea", "Descripción"), "StockKeepingUnit": F("string", "SKU"),
        "QuantityUnitOfMeasure": PICK("Unidad de medida", ["Each"])}),
    "Pricebook2": ("Lista de precios", {
        "Id": F("id", "Id. de lista de precios"), "Name": F("string", "Nombre"), "IsActive": F("boolean", "Activa"),
        "IsStandard": F("boolean", "Estándar")}),
    "PricebookEntry": ("Entrada de lista de precios", {
        "Id": F("id", "Id. de entrada"), "Pricebook2Id": REF("Pricebook2", "Pricebook2", "Lista de precios"),
        "Product2Id": REF("Product2", "Product2", "Producto"), "UnitPrice": F("currency", "Precio de lista"),
        "IsActive": F("boolean", "Activa"), "ProductCode": F("string", "Código de producto")}),
    "OpportunityLineItem": ("Producto de oportunidad", {
        "Id": F("id", "Id. de línea"), "OpportunityId": REF("Opportunity", "Opportunity", "Oportunidad"),
        "Product2Id": REF("Product2", "Product2", "Producto"), "PricebookEntryId": REF("PricebookEntry", "PricebookEntry", "Entrada de lista de precios"),
        "Quantity": F("double", "Cantidad"), "UnitPrice": F("currency", "Precio de venta"), "TotalPrice": F("currency", "Precio total"),
        "ListPrice": F("currency", "Precio de lista"), "Discount": F("percent", "Descuento"),
        "ProductCode": F("string", "Código de producto"), "Name": F("string", "Nombre")}),
    "Campaign": ("Campaña", {
        "Id": F("id", "Id. de campaña"), "Name": F("string", "Nombre de la campaña"),
        "Type": PICK("Tipo", ["Digital", "Evento", "Lanzamiento"]), "Status": PICK("Estado", ["Planificada", "En curso", "Completada"]),
        "StartDate": F("date", "Fecha de inicio"), "EndDate": F("date", "Fecha de finalización"), "IsActive": F("boolean", "Activa"),
        "BudgetedCost": F("currency", "Costo presupuestado"), "ActualCost": F("currency", "Costo real")}),
}


def salesforce_schema():
    return {"objects": {name: {"label": label, "fields": fields} for name, (label, fields) in SALESFORCE.items()}}


def sf_row(obj, values):
    fields = SALESFORCE[obj][1]
    unknown = set(values) - set(fields)
    if unknown:
        raise KeyError(f"{obj}: {sorted(unknown)}")
    return {name: values.get(name) for name in fields}


# ---------------------------------------------------------------- Odoo


def O(t, string, **extra):
    return {"type": t, "string": string, **extra}


def M2O(relation, string):
    return {"type": "many2one", "relation": relation, "string": string}


def SEL(string, values):
    return {"type": "selection", "string": string, "selection": values}


ODOO = {
    "res.company": {"id": O("integer", "ID"), "name": O("char", "Nombre de la empresa"), "display_name": O("char", "Nombre mostrado"),
                    "currency_id": M2O("res.currency", "Moneda")},
    "res.currency": {"id": O("integer", "ID"), "name": O("char", "Moneda"), "display_name": O("char", "Nombre mostrado"),
                     "symbol": O("char", "Símbolo")},
    "res.country": {"id": O("integer", "ID"), "name": O("char", "Nombre del país"), "display_name": O("char", "Nombre mostrado"),
                    "code": O("char", "Código del país")},
    "res.country.state": {"id": O("integer", "ID"), "name": O("char", "Nombre de la provincia"), "display_name": O("char", "Nombre mostrado"),
                          "code": O("char", "Código de la provincia"), "country_id": M2O("res.country", "País")},
    "res.partner.industry": {"id": O("integer", "ID"), "name": O("char", "Nombre"), "display_name": O("char", "Nombre mostrado"),
                             "full_name": O("char", "Nombre completo")},
    "res.users": {"id": O("integer", "ID"), "name": O("char", "Nombre"), "display_name": O("char", "Nombre mostrado"),
                  "login": O("char", "Inicio de sesión"), "active": O("boolean", "Activo")},
    "account.payment.term": {"id": O("integer", "ID"), "name": O("char", "Términos de pago"), "display_name": O("char", "Nombre mostrado")},
    "res.partner": {
        "id": O("integer", "ID"), "name": O("char", "Nombre"), "display_name": O("char", "Nombre mostrado"),
        "is_company": O("boolean", "Es una empresa"), "customer_rank": O("integer", "Rango de cliente"),
        "supplier_rank": O("integer", "Rango de proveedor"), "industry_id": M2O("res.partner.industry", "Industria"),
        "state_id": M2O("res.country.state", "Provincia"), "city": O("char", "Ciudad"), "country_id": M2O("res.country", "País"),
        "vat": O("char", "NIF"), "user_id": M2O("res.users", "Vendedor"),
        "property_payment_term_id": M2O("account.payment.term", "Términos de pago del cliente"), "active": O("boolean", "Activo"),
        "create_date": O("datetime", "Creado el")},
    "product.category": {"id": O("integer", "ID"), "name": O("char", "Nombre"), "display_name": O("char", "Nombre mostrado"),
                         "complete_name": O("char", "Nombre completo"), "parent_id": M2O("product.category", "Categoría padre")},
    "product.template": {
        "id": O("integer", "ID"), "name": O("char", "Nombre"), "display_name": O("char", "Nombre mostrado"),
        "default_code": O("char", "Referencia interna"), "categ_id": M2O("product.category", "Categoría del producto"),
        "list_price": O("float", "Precio de venta"), "standard_price": O("float", "Costo"),
        "type": SEL("Tipo de producto", [["consu", "Consumible"], ["service", "Servicio"], ["product", "Producto almacenable"]]),
        "detailed_type": SEL("Tipo de producto", [["consu", "Consumible"], ["service", "Servicio"], ["product", "Producto almacenable"]]),
        "sale_ok": O("boolean", "Se puede vender"), "purchase_ok": O("boolean", "Se puede comprar"), "active": O("boolean", "Activo")},
    "product.product": {
        "id": O("integer", "ID"), "display_name": O("char", "Nombre mostrado"), "default_code": O("char", "Referencia interna"),
        "product_tmpl_id": M2O("product.template", "Plantilla del producto"), "categ_id": M2O("product.category", "Categoría del producto"),
        "lst_price": O("float", "Precio de venta"), "standard_price": O("float", "Costo"), "active": O("boolean", "Activo")},
    "stock.location": {
        "id": O("integer", "ID"), "name": O("char", "Nombre de la ubicación"), "display_name": O("char", "Nombre mostrado"),
        "complete_name": O("char", "Nombre completo"),
        "usage": SEL("Tipo de ubicación", [["supplier", "Ubicación del proveedor"], ["view", "Vista"], ["internal", "Ubicación interna"],
                                         ["customer", "Ubicación del cliente"], ["inventory", "Pérdida de inventario"],
                                         ["production", "Producción"], ["transit", "Ubicación de tránsito"]])},
    "sale.order": {
        "id": O("integer", "ID"), "name": O("char", "Referencia del pedido"), "display_name": O("char", "Nombre mostrado"),
        "partner_id": M2O("res.partner", "Cliente"), "date_order": O("datetime", "Fecha de la orden"),
        "state": SEL("Estado", [["draft", "Cotización"], ["sent", "Cotización enviada"], ["sale", "Orden de venta"], ["cancel", "Cancelado"]]),
        "amount_untaxed": O("monetary", "Base imponible"), "amount_tax": O("monetary", "Impuestos"), "amount_total": O("monetary", "Total"),
        "currency_id": M2O("res.currency", "Moneda"), "user_id": M2O("res.users", "Vendedor"),
        "invoice_status": SEL("Estado de facturación", [["upselling", "Oportunidad de venta adicional"], ["invoiced", "Totalmente facturado"],
                                                      ["to invoice", "Por facturar"], ["no", "Nada que facturar"]]),
        "margin": O("monetary", "Margen"), "margin_percent": O("float", "Margen (%)"), "commitment_date": O("datetime", "Fecha de entrega"),
        "payment_term_id": M2O("account.payment.term", "Términos de pago"), "company_id": M2O("res.company", "Empresa"),
        "locked": O("boolean", "Bloqueado")},
    "sale.order.line": {
        "id": O("integer", "ID"), "order_id": M2O("sale.order", "Referencia del pedido"), "product_id": M2O("product.product", "Producto"),
        "name": O("text", "Descripción"), "product_uom_qty": O("float", "Cantidad"), "qty_delivered": O("float", "Cantidad entregada"),
        "qty_invoiced": O("float", "Cantidad facturada"), "price_unit": O("float", "Precio unitario"), "discount": O("float", "Descuento (%)"),
        "price_subtotal": O("monetary", "Subtotal"), "price_total": O("monetary", "Total"), "purchase_price": O("float", "Costo"),
        "margin": O("float", "Margen"), "margin_percent": O("float", "Margen (%)"), "order_partner_id": M2O("res.partner", "Cliente"),
        "salesman_id": M2O("res.users", "Vendedor"),
        "state": SEL("Estado del pedido", [["draft", "Cotización"], ["sent", "Cotización enviada"], ["sale", "Orden de venta"], ["cancel", "Cancelado"]]),
        "currency_id": M2O("res.currency", "Moneda"), "display_type": SEL("Tipo de visualización", [["line_section", "Sección"], ["line_note", "Nota"]]),
        "create_date": O("datetime", "Creado el")},
    "account.move": {
        "id": O("integer", "ID"), "name": O("char", "Número"), "display_name": O("char", "Nombre mostrado"),
        "move_type": SEL("Tipo", [["entry", "Asiento contable"], ["out_invoice", "Factura de cliente"], ["out_refund", "Factura rectificativa de cliente"],
                                  ["in_invoice", "Factura de proveedor"], ["in_refund", "Reembolso de proveedor"],
                                  ["out_receipt", "Recibo de ventas"], ["in_receipt", "Recibo de compra"]]),
        "partner_id": M2O("res.partner", "Contacto"), "commercial_partner_id": M2O("res.partner", "Entidad comercial"),
        "invoice_date": O("date", "Fecha de factura"), "invoice_date_due": O("date", "Fecha de vencimiento"), "date": O("date", "Fecha"),
        "amount_untaxed": O("monetary", "Base imponible"), "amount_tax": O("monetary", "Impuesto"), "amount_total": O("monetary", "Total"),
        "amount_residual": O("monetary", "Importe adeudado"), "amount_total_signed": O("monetary", "Total con signo"),
        "amount_residual_signed": O("monetary", "Importe adeudado con signo"),
        "payment_state": SEL("Estado del pago", [["not_paid", "No pagadas"], ["in_payment", "En proceso de pago"], ["paid", "Pagado"],
                                                ["partial", "Pagado parcialmente"], ["reversed", "Revertido"], ["invoicing_legacy", "Sistema anterior de facturación"]]),
        "state": SEL("Estado", [["draft", "Borrador"], ["posted", "Publicado"], ["cancel", "Cancelado"]]),
        "currency_id": M2O("res.currency", "Moneda"), "invoice_origin": O("char", "Origen"), "invoice_user_id": M2O("res.users", "Vendedor"),
        "ref": O("char", "Referencia"), "invoice_payment_term_id": M2O("account.payment.term", "Términos de pago")},
    "stock.quant": {
        "id": O("integer", "ID"), "product_id": M2O("product.product", "Producto"), "location_id": M2O("stock.location", "Ubicación"),
        "quantity": O("float", "Cantidad"), "reserved_quantity": O("float", "Cantidad reservada"), "lot_id": M2O("stock.lot", "Número de lote/serie"),
        "in_date": O("datetime", "Fecha de entrada"), "company_id": M2O("res.company", "Empresa")},
    "stock.move": {
        "id": O("integer", "ID"), "product_id": M2O("product.product", "Producto"), "date": O("datetime", "Fecha programada"),
        "state": SEL("Estado", [["draft", "Nuevo"], ["waiting", "Esperando otro movimiento"], ["confirmed", "En espera"],
                                ["partially_available", "Parcialmente disponible"], ["assigned", "Disponible"], ["done", "Hecho"], ["cancel", "Cancelado"]]),
        "product_uom_qty": O("float", "Demanda"), "quantity": O("float", "Cantidad"), "location_id": M2O("stock.location", "Ubicación de origen"),
        "location_dest_id": M2O("stock.location", "Ubicación de destino"),
        "picking_code": SEL("Tipo de operación", [["incoming", "Recepción"], ["outgoing", "Entrega"], ["internal", "Traslado interno"]]),
        "location_usage": SEL("Tipo de ubicación de origen", [["supplier", "Ubicación del proveedor"], ["internal", "Ubicación interna"],
                                                            ["customer", "Ubicación del cliente"], ["inventory", "Pérdida de inventario"]]),
        "location_dest_usage": SEL("Tipo de ubicación de destino", [["supplier", "Ubicación del proveedor"], ["internal", "Ubicación interna"],
                                                                  ["customer", "Ubicación del cliente"], ["inventory", "Pérdida de inventario"]]),
        "origin": O("char", "Documento origen"), "reference": O("char", "Referencia"), "price_unit": O("float", "Precio unitario"),
        "sale_line_id": M2O("sale.order.line", "Línea de venta"), "purchase_line_id": M2O("purchase.order.line", "Línea de orden de compra"),
        "company_id": M2O("res.company", "Empresa")},
    "purchase.order": {
        "id": O("integer", "ID"), "name": O("char", "Referencia del pedido"), "display_name": O("char", "Nombre mostrado"),
        "partner_id": M2O("res.partner", "Proveedor"), "date_order": O("datetime", "Fecha límite del pedido"),
        "date_approve": O("datetime", "Fecha de confirmación"), "date_planned": O("datetime", "Llegada prevista"),
        "state": SEL("Estado", [["draft", "Solicitud de presupuesto"], ["sent", "Solicitud de presupuesto enviada"], ["to approve", "Para aprobar"],
                                ["purchase", "Orden de compra"], ["done", "Bloqueado"], ["cancel", "Cancelado"]]),
        "amount_untaxed": O("monetary", "Base imponible"), "amount_total": O("monetary", "Total"), "currency_id": M2O("res.currency", "Moneda"),
        "user_id": M2O("res.users", "Comprador")},
    "purchase.order.line": {
        "id": O("integer", "ID"), "order_id": M2O("purchase.order", "Referencia del pedido"), "product_id": M2O("product.product", "Producto"),
        "name": O("text", "Descripción"), "product_qty": O("float", "Cantidad"), "qty_received": O("float", "Cantidad recibida"),
        "qty_invoiced": O("float", "Cantidad facturada"), "price_unit": O("float", "Precio unitario"), "price_subtotal": O("monetary", "Subtotal"),
        "date_planned": O("datetime", "Llegada prevista"), "partner_id": M2O("res.partner", "Proveedor"),
        "state": SEL("Estado", [["draft", "Solicitud de presupuesto"], ["sent", "Solicitud de presupuesto enviada"], ["to approve", "Para aprobar"],
                                ["purchase", "Orden de compra"], ["done", "Bloqueado"], ["cancel", "Cancelado"]])},
}


def odoo_schema():
    return {"models": {name: {"fields": fields} for name, fields in ODOO.items()}}


def odoo_row(model, values):
    fields = ODOO[model]
    unknown = set(values) - set(fields)
    if unknown:
        raise KeyError(f"{model}: {sorted(unknown)}")
    return {name: values.get(name) for name in fields}

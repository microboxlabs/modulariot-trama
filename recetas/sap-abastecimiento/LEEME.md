# Abastecimiento en SAP S/4HANA: gasto, entregas, facturas y precios

Muestra a qué proveedores se les compra, cuáles entregan tarde, qué facturas tienen fecha anterior a su pedido y qué materiales se compraron más caros que la vez anterior.

## Preguntas que responde

- ¿En qué proveedores se concentra el gasto y cuáles son clase A, B o C?
- ¿Cuánto se compró a cada proveedor por año y grupo de compras?
- ¿Qué proveedores entregan después de la fecha del pedido y cuántos días tarde?
- ¿En qué centros se atrasan las entregas de un proveedor?
- ¿Qué pedidos siguen pendientes de entrega y cuáles ya vencieron?
- ¿Qué facturas tienen fecha anterior a la creación de su pedido?
- ¿Qué materiales se compraron más caros que en el pedido anterior y cuánto costó la diferencia?

## Qué lee de SAP

| Fuente | Servicio y entidad | Campos |
| --- | --- | --- |
| Pedidos de compra | `API_PURCHASEORDER_PROCESS_SRV/A_PurchaseOrder` | PurchaseOrder, CompanyCode, PurchasingDocumentDeletionCode, CreationDate, Supplier, PurchasingGroup, PurchaseOrderDate. Pedidos de la sociedad con fecha de pedido desde `desde`. |
| Posiciones de pedido | `API_PURCHASEORDER_PROCESS_SRV/A_PurchaseOrderItem` | PurchaseOrder, PurchaseOrderItem, PurchaseOrderItemText, Material, Plant, OrderQuantity, NetPriceAmount, NetPriceQuantity, DocumentCurrency, GoodsReceiptIsExpected, IsCompletelyDelivered, PurchasingDocumentDeletionCode |
| Repartos de pedido | `API_PURCHASEORDER_PROCESS_SRV/A_PurchaseOrderScheduleLine` | PurchasingDocument, PurchasingDocumentItem, ScheduleLine, ScheduleLineDeliveryDate, ScheduleLineOrderQuantity |
| Entradas de mercancía | `API_MATERIAL_DOCUMENT_SRV/A_MaterialDocumentHeader` | MaterialDocumentYear, MaterialDocument, PostingDate. Documentos de entrada para pedido (`GoodsMovementCode` 01) contabilizados desde `desde`. |
| Posiciones de entrada | `API_MATERIAL_DOCUMENT_SRV/A_MaterialDocumentItem` | MaterialDocumentYear, MaterialDocument, MaterialDocumentItem, PurchaseOrder, PurchaseOrderItem, QuantityInBaseUnit, GoodsMovementIsCancelled. Clase de movimiento 101. |
| Facturas de proveedor | `API_SUPPLIERINVOICE_PROCESS_SRV/A_SupplierInvoice` | SupplierInvoice, FiscalYear, SupplierInvoiceIDByInvcgParty, InvoicingParty, DocumentDate, PostingDate, DocumentCurrency, InvoiceGrossAmount, SupplierInvoiceIsCreditMemo, IsReversal, IsReversed. Facturas de la sociedad contabilizadas desde `desde`. |
| Posiciones de factura con pedido | `API_SUPPLIERINVOICE_PROCESS_SRV/A_SuplrInvcItemPurOrdRef` | SupplierInvoice, FiscalYear, SupplierInvoiceItem, PurchaseOrder, PurchaseOrderItem, SupplierInvoiceItemAmount |
| Proveedores | `API_BUSINESS_PARTNER/A_Supplier` | Supplier, SupplierName |

Trama lee SAP solo al preparar los datos: cuando usted ejecuta la preparación o, en la ejecución programada, una vez al día. Las pizarras leen las tablas publicadas, nunca SAP.

## Qué debe configurar en SAP

**S/4HANA Cloud, edición pública.** Cree un sistema de comunicación con un usuario de entrada (autenticación básica o certificado de cliente) y un acuerdo de comunicación por escenario:

| Escenario | Cubre |
| --- | --- |
| SAP_COM_0053 | Pedidos de compra |
| SAP_COM_0057 | Facturas de proveedor. Confirme el número en la app «Escenarios de comunicación» de su sistema, buscando `API_SUPPLIERINVOICE_PROCESS_SRV`. |
| SAP_COM_0108 | Documentos de material |
| SAP_COM_0008 | Interlocutores comerciales: proveedores |

La dirección de la conexión en Trama es `https://my<número>-api.s4hana.cloud.sap/sap/opu/odata/sap/`.

**S/4HANA on-premise o edición privada.** Las mismas API son servicios de SAP Gateway. Actívelos en la transacción `/IWFND/MAINT_SERVICE`: `API_PURCHASEORDER_PROCESS_SRV`, `API_MATERIAL_DOCUMENT_SRV`, `API_SUPPLIERINVOICE_PROCESS_SRV` y `API_BUSINESS_PARTNER`. El usuario necesita solo lectura (actividad 03):

| Objeto de autorización | Para |
| --- | --- |
| `S_SERVICE` | Llamar a los cuatro servicios |
| `M_BEST_EKO`, `M_BEST_EKG`, `M_BEST_WRK`, `M_BEST_BSA` | Pedidos de compra por organización de compras, grupo de compras, centro y clase de pedido |
| `M_MSEG_WMB` | Documentos de material de los centros |
| `M_RECH_BUK`, `M_RECH_WRK` | Facturas de proveedor de la sociedad y de los centros |
| `F_LFA1_GEN`, `B_BUPA_RLT` | Datos generales de proveedores |

La dirección es `https://<servidor>:<puerto>/sap/opu/odata/sap/` y la conexión lleva el mandante.

## Parámetros

| Parámetro | Por defecto | Uso |
| --- | --- | --- |
| `sociedad` | CL10 | Sociedad de los pedidos y de las facturas. |
| `desde` | 2024-07-01 | Se leen los pedidos con fecha de pedido, las entradas de mercancía y las facturas contabilizadas desde este día. |
| `tolerancia_dias` | 0 | Días después de la fecha de entrega en que una entrega todavía es a tiempo. |
| `umbral_atraso_pct` | 50 | Porcentaje de posiciones atrasadas en un semestre desde el que un proveedor es hallazgo. |
| `umbral_alza_pct` | 5 | Alza de precio, en porcentaje, desde la que una posición es hallazgo. |
| `pct_clase_a` | 80 | Gasto acumulado que cubre la clase A. |
| `pct_clase_b` | 95 | Gasto acumulado que cubren las clases A y B. |
| `min_facturas_antes` | 3 | Facturas con fecha anterior a su pedido, en los 12 meses al corte, desde las que un proveedor es hallazgo. |
| `pct_facturas_antes` | 20 | Parte mínima de las facturas del proveedor en esos 12 meses que deben tener fecha anterior a su pedido. |

## Tablas que publica

| Tabla | Una fila es |
| --- | --- |
| `ab_gasto_proveedor` | Un proveedor: gasto del período, participación, participación acumulada y clase ABC |
| `ab_gasto_anual` | Un proveedor en un grupo de compras y un año: facturas y gasto |
| `ab_entregas` | Una posición de pedido recibida: fecha de entrega, primera entrada y días de atraso |
| `ab_atrasos` | Un proveedor en un semestre: posiciones recibidas, atrasadas y días de atraso promedio |
| `ab_pendientes` | Una posición de pedido pendiente de entrega al corte |
| `ab_facturas` | Una factura de proveedor con su pedido |
| `ab_precios` | Una posición de pedido con el precio del pedido anterior del mismo material y centro |
| `ab_totales` | Una fuente en un mes: filas y totales leídos |

## Definiciones

| Término | Definición |
| --- | --- |
| Gasto | Suma de `SupplierInvoiceItemAmount` de las posiciones de factura con pedido, sin IVA. Las notas de crédito restan. Las facturas anuladas y sus anulaciones no se cuentan. |
| Clase ABC | Proveedores ordenados por gasto del período. Clase A hasta completar `pct_clase_a` % del gasto, contando el proveedor que cruza ese límite. Clase B hasta `pct_clase_b` %. Clase C el resto. |
| Grupo de compras | El del pedido que liquida cada posición de factura (`PurchasingGroup`). El grupo principal de un proveedor es el de mayor gasto. |
| Fecha de entrega | La del último reparto de la posición (`ScheduleLineDeliveryDate`). |
| Entrega atrasada | La primera entrada de mercancía de la posición llegó más de `tolerancia_dias` días después de la fecha de entrega. |
| Pendiente | Posición que espera entrada de mercancía, sin marca de entrega final y con menos cantidad recibida que pedida. |
| Factura anterior al pedido | La fecha de la factura (`DocumentDate`) es anterior a la creación del pedido (`CreationDate`). Si la factura liquida varios pedidos, se compara con el creado más tarde. |
| Alza | Precio unitario (`NetPriceAmount` / `NetPriceQuantity`) más de `umbral_alza_pct` % sobre el del pedido anterior del mismo material, centro y moneda, por fecha de pedido. |
| Sobrecosto | (Precio − precio anterior) × cantidad pedida, en las posiciones con alza. |

## Controles

| Control | Severidad | Hallazgo |
| --- | --- | --- |
| Proveedores con entregas atrasadas sobre el umbral | Crítico | Proveedor y semestre con al menos `umbral_atraso_pct` % de sus posiciones recibidas con atraso |
| Pedidos creados después de la factura | Aviso | Proveedor con al menos `min_facturas_antes` facturas de los 12 meses al corte con el pedido creado después de la factura, que son al menos el `pct_facturas_antes` % de sus facturas de esos meses. Revise si hay un contrato marco o si son reembolsos de aduana |
| Alzas de precio sobre el pedido anterior | Aviso | Proveedor y año con posiciones de pedido sobre `umbral_alza_pct` % del precio anterior |

## Supuestos y límites

- La fecha de corte es el día más reciente con pedidos creados, facturas o entradas de mercancía leídos.
- Las posiciones de pedido, los repartos y las posiciones de factura no tienen fecha en la API. Se leen completos y la receta usa los de los pedidos y facturas leídos. En un sistema con muchos años de historia, esta es la lectura más larga.
- Los pedidos marcados para borrar (`PurchasingDocumentDeletionCode` L) no se cuentan.
- Las entradas anuladas en SAP no se cuentan. Las devoluciones al proveedor (clase 122) no se restan de la cantidad recibida.
- El atraso se mide con la primera entrada de la posición. Una posición entregada en partes cuenta como entregada en la fecha de la primera parte.
- Con varios repartos por posición, la entrega se compara con el último.
- La cantidad recibida está en la unidad base del material y la pedida en la unidad del pedido. Si son distintas, la cantidad pendiente no es exacta.
- Los servicios no esperan entrada de mercancía y no tienen atraso de entrega.
- El gasto suma los montos en la moneda de cada factura. Si hay facturas en otra moneda, el control de calidad «Todas las facturas están en la misma moneda» de `ab_facturas` falla.
- Las posiciones de factura sin pedido (contabilizadas en una cuenta de mayor) no se leen y no suman gasto. Esas facturas fallan el control de calidad «Cada factura liquida al menos un pedido leído».
- El precio se compara entre pedidos. Las diferencias de precio que aparecen recién en la factura no se ven aquí.
- El primer pedido leído de cada material y centro no tiene con qué compararse.

## Campos propios

Los campos agregados con extensibilidad (prefijo `YY1_` en la nube, `ZZ1_` en on-premise) aparecen en la API cuando su uso en la API está habilitado para el objeto de negocio. Para usar uno:

1. En la pizarra «Preparación», agregue el campo al `$select` de la consulta de la fuente y a las columnas esperadas.
2. Agréguelo al paso que lo necesita, por ejemplo `posiciones_pedido` para una categoría de compra propia.
3. Ejecute la preparación. Las pizarras pueden agrupar por la nueva columna.

## Totales para conciliar con el sistema

La tabla `ab_totales` y la parte inferior de la pizarra «Gasto por proveedor» muestran, por fuente y por mes de su fecha principal, las filas y los totales leídos. Compárelos para el mismo período con ME2N o ME80FN (pedidos de compra), MB51 con clase de movimiento 101 (entradas de mercancía) y MIR5 (facturas de proveedor), o con sus apps Fiori.

## Datos personales

La receta no lee correos, teléfonos, direcciones ni el usuario que creó cada pedido. Lee el nombre de cada proveedor (`SupplierName`) para identificar el gasto y los hallazgos. Si un proveedor es una persona natural, su nombre aparece en las tablas.

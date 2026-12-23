# Del pedido al cobro en SAP S/4HANA

Sigue cada pedido de venta hasta su salida de mercancía, su factura y su pago.

## Preguntas que responde

- ¿Qué porcentaje de los pedidos sale completo y a tiempo, y en qué planta falla?
- ¿Por qué fallan los pedidos que no cumplen: atraso, salida incompleta o crédito?
- ¿Qué pedidos están retenidos por crédito y hace cuántos días?
- ¿Cuántos días más tarda en salir un pedido que pasa por revisión de crédito?
- ¿Cuánta cartera está vencida, en qué tramos y de qué clientes?
- ¿Cómo evoluciona el DSO mes a mes?

## Qué lee de SAP

| Fuente | Servicio y entidad | Campos |
| --- | --- | --- |
| Pedidos de venta | `API_SALES_ORDER_SRV/A_SalesOrder` | SalesOrder, SalesOrderType, SoldToParty, CreationDate, RequestedDeliveryDate, TotalNetAmount, TransactionCurrency, TotalCreditCheckStatus, OverallSDDocumentRejectionSts |
| Posiciones de los pedidos | `API_SALES_ORDER_SRV/A_SalesOrderItem` | SalesOrder, SalesOrderItem, Material, RequestedQuantity, NetAmount, ProductionPlant, SalesDocumentRjcnReason |
| Entregas de salida | `API_OUTBOUND_DELIVERY_SRV;v=0002/A_OutbDeliveryHeader` | DeliveryDocument, CreationDate, ActualGoodsMovementDate, OverallGoodsMovementStatus |
| Posiciones de las entregas | `API_OUTBOUND_DELIVERY_SRV;v=0002/A_OutbDeliveryItem` | DeliveryDocument, DeliveryDocumentItem, ReferenceSDDocument, ReferenceSDDocumentItem, ActualDeliveryQuantity |
| Partidas de clientes | `API_OPLACCTGDOCITEMCUBE_SRV/A_OperationalAcctgDocItemCube` | CompanyCode, FiscalYear, AccountingDocument, AccountingDocumentItem, AccountingDocumentType, Customer, PostingDate, NetDueDate, ClearingDate, AmountInCompanyCodeCurrency, ReferenceDocumentType, BillingDocument, SalesDocument. Solo partidas de clientes (`FinancialAccountType eq 'D'`) de la sociedad. |
| Clientes | `API_BUSINESS_PARTNER/A_Customer` | Customer, CustomerName |

Trama lee SAP solo al preparar los datos: cuando usted ejecuta la preparación o, en la ejecución programada, una vez al día. Las pizarras leen las tablas publicadas, nunca SAP.

## Qué debe configurar en SAP

**S/4HANA Cloud, edición pública.** Cree un sistema de comunicación con un usuario de entrada (autenticación básica o certificado de cliente) y un acuerdo de comunicación por escenario:

| Escenario | Cubre |
| --- | --- |
| SAP_COM_0109 | Pedidos de venta y sus posiciones |
| SAP_COM_0106 | Entregas de salida y sus posiciones |
| SAP_COM_0303 o SAP_COM_0087 | Partidas contables (cubo de partidas operativas) |
| SAP_COM_0008 | Interlocutores comerciales: clientes |

La dirección de la conexión en Trama es `https://my<número>-api.s4hana.cloud.sap/sap/opu/odata/sap/`.

**S/4HANA on-premise o edición privada.** Las mismas API son servicios de SAP Gateway. Actívelos en la transacción `/IWFND/MAINT_SERVICE`: `API_SALES_ORDER_SRV`, `API_OUTBOUND_DELIVERY_SRV` versión 0002, `API_OPLACCTGDOCITEMCUBE_SRV` y `API_BUSINESS_PARTNER`. El usuario necesita solo lectura (actividad 03):

| Objeto de autorización | Para |
| --- | --- |
| `S_SERVICE` | Llamar a los cuatro servicios |
| `V_VBAK_VKO`, `V_VBAK_AAT` | Pedidos de la organización de ventas y la clase de pedido |
| `V_LIKP_VST` | Entregas de los puestos de expedición |
| `F_BKPF_BUK`, `F_BKPF_KOA` | Partidas de la sociedad, tipo de cuenta D |
| `F_KNA1_GEN`, `B_BUPA_RLT` | Datos generales del cliente |

La dirección es `https://<servidor>:<puerto>/sap/opu/odata/sap/` y la conexión lleva el mandante.

## Parámetros

| Parámetro | Por defecto | Uso |
| --- | --- | --- |
| `desde` | 2025-01-01 | Primera fecha de creación de pedidos y entregas, y de contabilización de partidas. Use una fecha anterior a la factura impaga más antigua. |
| `tipo_pedido` | OR | Clase de pedido que se mide. Para varias clases, edite el filtro de la fuente: `(SalesOrderType eq 'OR' or SalesOrderType eq 'ZOR')`. |
| `sociedad` | CL10 | Sociedad de las partidas de clientes. |
| `tolerancia_dias` | 0 | Días después de la fecha pedida que aún cuentan como a tiempo. |
| `dias_retencion` | 3 | Días retenido por crédito desde los que un pedido es hallazgo. |
| `meta_otif` | 85 | Meta de OTIF en porcentaje. |

## Tablas que publica

| Tabla | Una fila es |
| --- | --- |
| `pc_pedidos` | Un pedido, con su planta, crédito, salidas, factura y pago |
| `pc_otif_planta` | Una planta en un trimestre de la fecha pedida |
| `pc_cartera` | Una partida de cliente abierta a la fecha de corte |
| `pc_dso_mes` | Un cierre de mes, más la fecha de corte |
| `pc_totales` | Una fuente en un mes: filas y totales leídos |

## Indicadores

| Indicador | Fórmula | Referencia |
| --- | --- | --- |
| OTIF | Pedidos completos y a tiempo / pedidos cuya fecha pedida más `tolerancia_dias` es anterior al corte | SCOR (ASCM): las componentes «entregado completo» y «a tiempo» del pedido perfecto, medidas por pedido contra la fecha solicitada |
| DSO | Cartera abierta / facturación bruta de los últimos 90 días × 90 | Método estándar de período del DSO, con un período de 90 días |
| Tramos de atraso | Días desde `NetDueDate` hasta el corte: por vencer, 1 a 30, 31 a 60, 61 a 90, más de 90 | Informe de antigüedad de cuentas por cobrar |
| Días a la primera entrega | Creación de la primera entrega − creación del pedido | Tiempo de liberación del pedido |
| Días del pedido al cobro | Pago de la última factura − creación del pedido, por mes de pago | Ciclo del pedido al cobro |

Un pedido es completo y a tiempo cuando cada posición tuvo salida de mercancía por toda su cantidad hasta la fecha pedida más la tolerancia. La cartera usa montos brutos con IVA, igual que la facturación del DSO.

## Controles

| Control | Severidad | Hallazgo |
| --- | --- | --- |
| Clientes con pedidos retenidos por crédito sobre el plazo | Crítico | Cliente con pedidos en estado B por más de `dias_retencion` días: cantidad, monto neto, días del más antiguo y hasta cinco números de pedido |
| Clientes con cartera vencida a más de 90 días | Crítico | Cliente con partidas vencidas hace más de 90 días |
| Plantas bajo la meta de OTIF en el trimestre | Aviso | Planta con OTIF bajo `meta_otif` en lo que va del trimestre de la fecha de corte |

## Supuestos y límites

- La fecha de corte es el día más reciente con pedidos o partidas leídos.
- OTIF usa la salida de mercancía (`ActualGoodsMovementDate`), no la llegada al cliente ni la prueba de entrega.
- La fecha pedida es la de la cabecera. Las fechas confirmadas por reparto no se usan.
- La planta de un pedido es la de su primera posición.
- Los días retenido cuentan desde la creación del pedido. SAP no publica en esta API la fecha del bloqueo.
- Los montos de los pedidos están en su moneda; la cartera y el DSO, en la moneda de la sociedad.
- La cartera incluye anticipos y otras partidas de mayor especial. Para dejarlos fuera, agregue `and SpecialGLCode eq ''` al filtro de Partidas de clientes y `SpecialGLCode` a sus campos.
- Las posiciones de pedidos y de entregas no tienen fecha en la API: se leen completas y la receta usa las de los pedidos y entregas leídos.

## Campos propios

Los campos agregados con extensibilidad (prefijo `YY1_` en la nube, `ZZ1_` en on-premise) aparecen en la API cuando su uso en la API está habilitado para el objeto de negocio. Para usar uno:

1. En la pizarra «Preparación», agregue el campo al `$select` de la consulta de la fuente y a las columnas esperadas.
2. Agréguelo al paso que lo necesita, por ejemplo `pedidos_limpios` para un canal de venta propio.
3. Ejecute la preparación. Las pizarras pueden agrupar por la nueva columna.

## Totales para conciliar con el sistema

La tabla `pc_totales` y la parte inferior de la pizarra «Resumen» muestran, por fuente y por mes de su fecha principal, las filas y los totales leídos. Compárelos con VA05 (pedidos), VL06O (entregas) y FBL5N (partidas de clientes), o con sus apps Fiori, para el mismo período y los mismos filtros.

## Datos personales

La receta no lee correos, teléfonos ni direcciones. Lee el nombre de cada cliente (`CustomerName`) para identificar la cartera y los pedidos retenidos.

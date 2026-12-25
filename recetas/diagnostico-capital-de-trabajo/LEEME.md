# Diagnóstico de capital de trabajo en SAP S/4HANA

Calcula cuántos días de caja quedan en clientes, inventario y proveedores al cierre de cada mes, y qué los hizo cambiar.

## Preguntas que responde

- ¿Cuántos días dura el ciclo de caja y cómo cambió mes a mes?
- ¿Qué parte del cambio del último año viene de clientes, inventario o proveedores, y cuánta caja significa?
- ¿Qué stock lleva más de 120 días en bodega, en qué centro y cuánto vale?
- ¿Qué materiales tienen más días de cobertura con las salidas actuales?
- ¿Cuánto debemos a cada proveedor y en qué semanas vence?
- ¿Qué proveedores acortaron su plazo de pago?
- ¿Qué clientes concentran la cartera vencida?

## Qué lee de SAP

| Fuente | Servicio y entidad | Campos |
| --- | --- | --- |
| Partidas de clientes y proveedores | `API_OPLACCTGDOCITEMCUBE_SRV/A_OperationalAcctgDocItemCube` | CompanyCode, FiscalYear, AccountingDocument, AccountingDocumentItem, AccountingDocumentType, FinancialAccountType, Customer, Supplier, PostingDate, NetDueDate, ClearingDate, AmountInCompanyCodeCurrency, ReferenceDocumentType. Solo partidas de clientes y proveedores (`FinancialAccountType` D o K) de la sociedad, contabilizadas desde `desde` o abiertas en esa fecha. |
| Documentos de material | `API_MATERIAL_DOCUMENT_SRV/A_MaterialDocumentHeader` | MaterialDocumentYear, MaterialDocument, PostingDate |
| Posiciones de los documentos de material | `API_MATERIAL_DOCUMENT_SRV/A_MaterialDocumentItem` | MaterialDocumentYear, MaterialDocument, MaterialDocumentItem, Material, Plant, Batch, GoodsMovementType, DebitCreditCode, QuantityInBaseUnit |
| Valoración de los materiales | `API_PRODUCT_SRV/A_ProductValuation` | Product, ValuationArea, ValuationType, InventoryValuationProcedure, StandardPrice, MovingAveragePrice, PriceUnitQty |
| Descripciones de los materiales | `API_PRODUCT_SRV/A_ProductDescription` | Product, ProductDescription, en español |
| Clientes | `API_BUSINESS_PARTNER/A_Customer` | Customer, CustomerName |
| Proveedores | `API_BUSINESS_PARTNER/A_Supplier` | Supplier, SupplierName |

Trama lee SAP solo al preparar los datos: cuando usted ejecuta la preparación o, en la ejecución programada, una vez al día. Las pizarras leen las tablas publicadas, nunca SAP.

## Qué debe configurar en SAP

**S/4HANA Cloud, edición pública.** Cree un sistema de comunicación con un usuario de entrada (autenticación básica o certificado de cliente) y un acuerdo de comunicación por escenario:

| Escenario | Cubre |
| --- | --- |
| SAP_COM_0303 o SAP_COM_0087 | Partidas contables (cubo de partidas operativas) |
| SAP_COM_0108 | Documentos de material |
| SAP_COM_0009 | Productos: valoración y descripciones |
| SAP_COM_0008 | Interlocutores comerciales: clientes y proveedores |

La dirección de la conexión en Trama es `https://my<número>-api.s4hana.cloud.sap/sap/opu/odata/sap/`.

**S/4HANA on-premise o edición privada.** Las mismas API son servicios de SAP Gateway. Actívelos en la transacción `/IWFND/MAINT_SERVICE`: `API_OPLACCTGDOCITEMCUBE_SRV`, `API_MATERIAL_DOCUMENT_SRV`, `API_PRODUCT_SRV` y `API_BUSINESS_PARTNER`. El usuario necesita solo lectura (actividad 03):

| Objeto de autorización | Para |
| --- | --- |
| `S_SERVICE` | Llamar a los cuatro servicios |
| `F_BKPF_BUK`, `F_BKPF_KOA` | Partidas de la sociedad, tipos de cuenta D y K |
| `M_MSEG_WMB`, `M_MSEG_BMB` | Documentos de material de los centros y clases de movimiento |
| `M_MATE_WRK`, `M_MATE_STA` | Datos del material en los centros, vista de contabilidad |
| `F_KNA1_GEN`, `F_LFA1_GEN`, `B_BUPA_RLT` | Datos generales de clientes y proveedores |

La dirección es `https://<servidor>:<puerto>/sap/opu/odata/sap/` y la conexión lleva el mandante.

## Parámetros

| Parámetro | Por defecto | Uso |
| --- | --- | --- |
| `sociedad` | CL10 | Sociedad de las partidas de clientes y proveedores. |
| `desde` | 2025-01-01 | Primer mes de la serie. Se leen las partidas contabilizadas desde esta fecha y las que seguían abiertas en ella. |
| `dias_antiguedad` | 120 | Días desde la entrada a partir de los que el stock es antiguo. |
| `meta_ccc` | 60 | Meta del ciclo de caja en días. |
| `meses_comparacion` | 12 | La variación compara el corte con la misma fecha este número de meses antes. |
| `dias_cambio_plazo` | 10 | Días menos de plazo, contra el mismo trimestre un año antes, desde los que un proveedor es hallazgo. |

## Tablas que publica

| Tabla | Una fila es |
| --- | --- |
| `ct_indicadores` | Un cierre de mes, más la fecha de corte: saldos, DSO, DIO, DPO y ciclo de caja |
| `ct_variacion` | Un componente (clientes, inventario, proveedores o total) en la fecha de comparación y en el corte |
| `ct_stock_lotes` | Una entrada de mercancía con stock al corte, con sus días en bodega |
| `ct_stock_material` | Un centro y material con stock al corte: valor, parte antigua y cobertura |
| `ct_cobrar` | Un cliente con partidas abiertas al corte, por tramo de atraso |
| `ct_pagar` | Una partida de proveedor abierta al corte |
| `ct_plazos` | Un proveedor en un trimestre: plazo y días hasta el pago de sus facturas |
| `ct_totales` | Una fuente en un mes: filas y totales leídos |

## Indicadores

| Indicador | Fórmula | Referencia |
| --- | --- | --- |
| DSO | Cuentas por cobrar / ventas con IVA de los últimos 90 días × 90 | Días de cuentas por cobrar, método del período |
| DIO | Stock / costo de ventas de los últimos 90 días × 90 | Días de inventario |
| DPO | Cuentas por pagar / costo de ventas de los últimos 90 días × 90 | Días de cuentas por pagar |
| Ciclo de caja | DSO + DIO − DPO | Ciclo de conversión de caja |
| Caja usada | Cambio de cuentas por cobrar + cambio de stock − cambio de cuentas por pagar entre las dos fechas | Variación del capital de trabajo operativo |
| Cobertura | Stock / salidas de los últimos 90 días × 90 | Días de stock al ritmo de salidas actual |
| Días en bodega | Corte − fecha de la entrada | Antigüedad del stock por entrada |

Las ventas son las facturas de ventas contabilizadas a clientes (`ReferenceDocumentType` VBRK). El costo de ventas son las salidas para entregas (clase de movimiento 601) menos sus anulaciones (602), valoradas al precio del material. El stock suma las entradas y resta las salidas de todos los documentos de material.

## Controles

| Control | Severidad | Hallazgo |
| --- | --- | --- |
| Stock con más días en bodega que el umbral | Aviso | Centro y material con unidades que entraron hace más de `dias_antiguedad` días |
| Ciclo de caja sobre la meta | Aviso | El ciclo de caja del corte supera `meta_ccc` |
| Proveedores que acortaron el plazo de pago | Aviso | Proveedor cuyo plazo del trimestre del corte bajó al menos `dias_cambio_plazo` días contra el mismo trimestre un año antes |

## Supuestos y límites

- La fecha de corte es el día más reciente con partidas o documentos de material leídos.
- Las posiciones de los documentos de material se leen completas, sin filtro de fecha: el stock de cada fecha es la suma de todos los movimientos hasta ella. Una fuente lee hasta 5 millones de filas.
- El stock de todas las fechas usa el precio actual del material: precio medio variable si su control de precios es V, precio estándar si es S. Por eso el stock de meses pasados puede diferir de los cierres contables de esos meses.
- La receta suma los centros de todos los documentos de material. Si hay centros de otras sociedades, agregue a la fuente de posiciones un filtro como `$filter=Plant eq '1100' or Plant eq '1200'`.
- El stock en consignación de proveedores (stock especial K) se suma como propio. Para excluirlo, agregue `InventorySpecialStockType` a los campos y `InventorySpecialStockType ne 'K'` al filtro de la fuente de posiciones.
- El stock en tránsito entre centros (traslado en dos pasos) no se cuenta hasta la entrada en el centro de destino.
- Las entradas a stock bloqueado de entrada de mercancías (clases 103, 104 y 124) no se suman: ese stock no está valorado. Se suma cuando se libera (105).
- Sin lote, las salidas consumen primero las entradas más antiguas: el stock que queda es el de las entradas más recientes.
- Las cuentas por pagar incluyen IVA y el costo de ventas no. El DPO sale algo más alto que con montos netos.
- Las partidas incluyen anticipos y otras partidas de mayor especial. Para dejarlos fuera, agregue `SpecialGLCode` a los campos y `and SpecialGLCode eq ''` al filtro de la fuente de partidas.
- El plazo se mide desde la contabilización de la factura. SAP calcula el vencimiento desde la fecha base de la condición de pago, que puede ser la fecha del documento.
- En las primeras fechas de la serie, los 90 días empiezan antes de `desde` y las ventas salen incompletas. Esas fechas tienen `ventana_completa` falso y las pizarras no las muestran.

## Campos propios

Los campos agregados con extensibilidad (prefijo `YY1_` en la nube, `ZZ1_` en on-premise) aparecen en la API cuando su uso en la API está habilitado para el objeto de negocio. Para usar uno:

1. En la pizarra «Preparación», agregue el campo al `$select` de la consulta de la fuente y a las columnas esperadas.
2. Agréguelo al paso que lo necesita, por ejemplo `movimientos` para una línea de producto propia.
3. Ejecute la preparación. Las pizarras pueden agrupar por la nueva columna.

## Totales para conciliar con el sistema

La tabla `ct_totales` y la parte inferior de la pizarra «Resumen» muestran, por fuente y por mes de su fecha principal, las filas y los totales leídos. Compárelos con FBL5N (partidas de clientes), FBL1N (partidas de proveedores) y MB51 (documentos de material), o con sus apps Fiori, para el mismo período y los mismos filtros. Cuando el corte es hoy, `ct_stock_material` se compara con MB52 (stock actual por centro y material).

## Datos personales

La receta no lee correos, teléfonos ni direcciones. Lee el nombre de cada cliente (`CustomerName`) y de cada proveedor (`SupplierName`) para identificar los saldos. Si un cliente o proveedor es una persona natural, su nombre aparece en las tablas.

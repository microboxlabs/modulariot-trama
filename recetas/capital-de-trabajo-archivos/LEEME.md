# Capital de trabajo con exportaciones de SAP

Diagnóstico de capital de trabajo con tres listas que TI del cliente exporta de SAP GUI. Trama no se conecta a SAP: lee los archivos en su computador.

## Preguntas que responde

- ¿Cuántos días de caja inmoviliza la operación al cierre de cada mes y cómo evoluciona?
- ¿Qué explica el cambio del ciclo de caja: cobro, inventario o pago a proveedores?
- ¿Cuánta cartera está vencida, en qué tramos y de qué clientes?
- ¿Qué clientes tienen deuda vencida hace más de 90 días?
- ¿Cuánto debemos a proveedores, con qué plazos y cuánto está vencido?
- ¿Qué proveedores acortaron su plazo de pago respecto del año anterior?
- ¿Cuánto stock lleva más de 120 días en bodega, en qué centro y de qué material?

## Qué pedirle a TI del cliente

Tres listas de SAP GUI, una por archivo. Las transacciones y sus columnas son las mismas en SAP ECC 6.0 y en S/4HANA, así que el archivo sale igual en ambos. TI no da acceso a SAP, no crea usuarios ni instala nada.

| Archivo | Transacción | Selección |
| --- | --- | --- |
| Partidas de clientes | FBL5N | Sociedad; todas las cuentas de deudor; **Todas las partidas** con fecha de contabilización desde la fecha inicial (ver abajo) hasta la fecha de corte; tipo **Partidas normales** |
| Partidas de proveedores | FBL1N | Sociedad; todas las cuentas de acreedor; **Todas las partidas** desde su fecha inicial hasta la misma fecha de corte; tipo **Partidas normales** |
| Documentos de material | MB51 | Los centros de la sociedad; todas las clases de movimiento; fecha de contabilización desde la puesta en marcha de SAP, o desde una fecha con stock cero en esos centros, hasta la fecha de corte |

Columnas de la disposición de cada lista (Configuración → Disposición → Modificar). El orden no importa y puede haber columnas de más. La receta busca cada columna por su nombre: si SAP exporta un encabezado abreviado, como «Venc.neto», cámbielo en la primera fila del archivo por el nombre de esta tabla.

| Transacción | Columnas |
| --- | --- |
| FBL5N | Sociedad, Cliente, Nombre 1, Clase de documento, Nº documento, Ejercicio, Posición, Fecha de contabilización, Vencimiento neto, Importe en ML, Moneda local, Fecha de compensación, Referencia |
| FBL1N | Sociedad, Proveedor, Nombre 1, Clase de documento, Nº documento, Ejercicio, Posición, Fecha de contabilización, Vencimiento neto, Importe en ML, Moneda local, Fecha de compensación, Referencia |
| MB51 | Material, Texto breve de material, Centro, Lote, Clase de movimiento, Documento material, Posición, Fecha de contabilización, Cantidad, Importe ML, Moneda |

Si FBL5N o FBL1N no ofrecen Nombre 1, TI lo agrega como campo especial de la visualización de partidas: KNA1-NAME1 para clientes y LFA1-NAME1 para proveedores.

Exporte cada lista de una de estas formas:

| Menú | Archivo |
| --- | --- |
| **Lista → Exportar → Hoja de cálculo**, formato Excel | .xlsx |
| **Lista → Exportar → Fichero local**, formato Hoja de cálculo | Texto con tabuladores, .txt |

Trama también lee archivos .csv y .txt separados por tabulador, `;`, `,` o `|`, como un Excel guardado como CSV, y detecta el separador. Acepta archivos en UTF-8, UTF-16 o Windows-1252, importes como los escribe SAP con idioma de acceso español (`1.234.567-`, signo menos a la derecha) y fechas `dd.mm.aaaa`.

Fecha inicial de FBL5N y FBL1N: ejecute la lista con **Partidas abiertas** a la fecha del primer cierre que quiere analizar. La fecha de contabilización más antigua de esas partidas es la fecha inicial. Pida las tres listas con la misma fecha de corte. Para las pruebas, `mocks/generar/exportaciones_sap.py` escribe estas tres listas de la empresa simulada Velmora Automotriz en `mocks/datos/exportaciones/`.

## Parámetros

| Parámetro | Por defecto | Uso |
| --- | --- | --- |
| `clases_factura` | RV | Clases de documento de FBL5N que suman la facturación. Varias, separadas por coma: `RV,DR`. |
| `clases_factura_proveedor` | RE,KR | Clases de documento de FBL1N que son facturas. Dan el plazo de pago de cada proveedor. |
| `movimientos_costo_venta` | 601,602 | Clases de movimiento de MB51 que suman el costo de ventas: salida por entrega y su anulación. |
| `dias_ventana` | 90 | Días de facturación y de costo de ventas que usa cada cierre. |
| `dias_stock_antiguo` | 120 | Días en bodega desde los que un lote es stock antiguo. |
| `dias_cambio_plazo` | 10 | Cambio del plazo de pago de un proveedor respecto del trimestre anterior desde el que la pizarra Proveedores lo lista. |
| `alza_ccc_dias` | 10 | Alza del ciclo de caja en tres meses que genera hallazgo. |
| `dio_maximo` | 75 | Días de inventario sobre los que hay hallazgo. |
| `baja_dpo_dias` | 10 | Baja de los días de pago en doce meses que genera hallazgo. |

## Tablas que publica

| Tabla | Una fila es |
| --- | --- |
| `cta_capital_mes` | Un cierre de mes, más la fecha de corte: cartera, stock, deuda con proveedores, DSO, DIO, DPO y ciclo de caja |
| `cta_cartera` | Una partida de cliente abierta a la fecha de corte |
| `cta_proveedores` | Una partida de proveedor abierta a la fecha de corte |
| `cta_plazos` | Un proveedor en un trimestre: facturas, plazo de pago y días hasta el pago |
| `cta_stock` | Un lote con stock al corte; en materiales sin lote, una entrada que aún queda en stock |
| `cta_totales` | Un archivo, una clase de documento o de movimiento y un mes: filas e importes |

## Indicadores

Los días se calculan sobre 90 días corridos que terminan en cada cierre (`dias_ventana`). Para la base anual de los textos de finanzas, cambie `dias_ventana` a 365.

| Indicador | Fórmula | Referencia |
| --- | --- | --- |
| DSO, días de cobro | Cartera abierta / facturación bruta de los últimos 90 días × 90 | Período medio de cobro (Brealey, Myers y Allen, *Principios de finanzas corporativas*), con un período de 90 días |
| DIO, días de inventario | Stock valorizado / costo de ventas de los últimos 90 días × 90 | Días de inventario, mismo texto |
| DPO, días de pago | Deuda con proveedores / costo de ventas de los últimos 90 días × 90 | Período medio de pago, mismo texto |
| Ciclo de caja (CCC) | DSO + DIO − DPO | Ciclo de conversión del efectivo (Richards y Laughlin, «A Cash Conversion Cycle Approach to Liquidity Analysis», *Financial Management*, 1980) |
| Plazo de pago | Días desde la contabilización hasta el vencimiento neto de las facturas del trimestre, promedio ponderado por importe | Condiciones de pago del proveedor |
| Tramos de atraso | Días desde el vencimiento neto hasta el corte: por vencer, 1 a 30, 31 a 60, 61 a 90, más de 90 | Informe de antigüedad de cuentas por cobrar y por pagar |
| Antigüedad del stock | Días desde la entrada de mercancía del lote hasta el corte | Informe de antigüedad de inventario; sin lote, primeras entradas, primeras salidas |

Cada término sale de un archivo:

| Término | Archivo y cálculo |
| --- | --- |
| Cartera abierta | FBL5N: partidas contabilizadas hasta la fecha y sin compensar a esa fecha |
| Facturación bruta | FBL5N: partidas de las clases de `clases_factura`, con IVA como la cartera |
| Deuda con proveedores | FBL1N: partidas abiertas a la fecha, con el signo cambiado. Incluye el IVA de los proveedores nacionales. |
| Stock valorizado | MB51: suma de Importe ML hasta la fecha |
| Costo de ventas | MB51: Importe ML de las clases de `movimientos_costo_venta`, con el signo cambiado |

## Controles

| Control | Severidad | Hallazgo |
| --- | --- | --- |
| Ciclo de caja en alza | Crítico | El ciclo de caja al corte subió más de `alza_ccc_dias` días respecto de tres cierres antes |
| Días de inventario sobre el máximo | Aviso | El DIO al corte supera `dio_maximo` |
| Días de pago a proveedores en baja | Aviso | El DPO al corte bajó más de `baja_dpo_dias` días respecto de doce cierres antes |
| Clientes con cartera vencida a más de 90 días | Crítico | Cliente con partidas vencidas hace más de 90 días al corte |

## Supuestos y límites

- La fecha de corte es el día más reciente con partidas o movimientos en los tres archivos.
- La serie empieza en el mes de la primera partida de cliente. Las pizarras muestran los cierres cuya ventana de 90 días cae entera dentro de los archivos.
- La cartera y la deuda de un cierre incluyen solo partidas contabilizadas dentro del período del archivo. Los cierres anteriores al primer cierre analizado pueden salir bajos.
- El stock de cada cierre es la suma de los movimientos de MB51 desde el primero del archivo. Si MB51 parte con stock, el stock y el DIO salen bajos en esa cantidad.
- La deuda con proveedores incluye el IVA de las facturas de proveedores nacionales y el costo de ventas no. El DPO sale algo más alto que con montos netos.
- El costo de ventas son las salidas por entrega de MB51. Los consumos a centro de costo (201) bajan el stock pero no son costo de ventas.
- Los anticipos y otras partidas de mayor especial quedan fuera si la lista se pide con tipo Partidas normales.
- La moneda es la moneda local de la sociedad. Si hay varias sociedades en un archivo, se suman.

## Clientes con años de historia en SAP

MB51 desde la puesta en marcha puede tener millones de filas. En un piloto con un cliente así:

1. Pida MB51 desde la fecha inicial, y el stock valorizado a esa fecha por centro, material y lote con MB5B (Stock en fecha de contabilización). La receta todavía no lee el archivo de MB5B: sin él, el stock y el DIO salen bajos en el valor del stock inicial.
2. Como paso siguiente, concilie los saldos de clientes, proveedores e inventario con el mayor: FAGLB03 o FS10N de las cuentas asociadas de clientes y de proveedores y de las cuentas de existencias, a la fecha inicial y al corte.

## Totales para conciliar con SAP

La tabla `cta_totales` y la parte inferior de la pizarra «Resumen» muestran, por archivo, clase y mes de contabilización, las filas y la suma de los importes. Compárelas con SAP para el mismo período:

| Archivo | En SAP |
| --- | --- |
| FBL5N | Total de Importe en ML de FBL5N con subtotales por clase de documento |
| FBL1N | Total de Importe en ML de FBL1N con subtotales por clase de documento |
| MB51 | Total de Importe ML y de Cantidad de MB51 con subtotales por clase de movimiento |

Una diferencia indica una selección distinta o un archivo cortado. Al corte, compare también los saldos:

| Pizarra | Debe coincidir con |
| --- | --- |
| Clientes, cartera abierta | FBL5N con Partidas abiertas a la fecha de corte |
| Proveedores, deuda | FBL1N con Partidas abiertas a la fecha de corte |
| Inventario, valor del stock | MB52 valorizado para los mismos centros |

## Datos personales

La receta no lee correos, teléfonos ni direcciones. Lee el nombre de cada cliente y proveedor (Nombre 1) para identificar la cartera y la deuda. Los archivos y las tablas quedan en este computador; solo los hallazgos de los controles salen a ModularIoT, y el de cartera vencida lleva el nombre del cliente.

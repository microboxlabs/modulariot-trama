# Mercado automotor: participación por marca y segmento

Mide la participación de mercado de cada marca de vehículos livianos y medianos en Chile, por segmento y mes, con el informe mensual público de ANAC.

## Preguntas que responde

- ¿Cuántos vehículos se vendieron en el último mes y en el año?
- ¿Qué participación tiene cada marca en SUV, camionetas, pasajeros y comerciales?
- ¿Qué marcas ganan o pierden participación frente al mes anterior y al promedio de 3 meses?
- ¿Cuánto del mercado tienen nuestras marcas y cómo cambia mes a mes?
- ¿Qué modelos se venden más en cada segmento?

## De dónde salen los datos

ANAC (Asociación Nacional Automotriz de Chile) publica cada mes en www.anac.cl el informe «Mercado Automotor» en PDF. Sus cifras son ventas a público según las inscripciones de vehículos nuevos en el Registro Civil. La receta lee esos informes convertidos a un CSV con estas columnas:

| Columna | Tipo | Contenido |
| --- | --- | --- |
| `periodo` | fecha | Primer día del mes del informe, por ejemplo 2026-11-01 |
| `marca` | texto | Marca como la escribe ANAC |
| `segmento` | texto | SUV, Camionetas, Pasajeros o Comerciales |
| `modelo` | texto | Vacío en las filas de marca; nombre del modelo en las filas del ranking de modelos |
| `unidades` | entero | Unidades vendidas en el mes |

Cada mes lleva una fila por marca y segmento con ventas, de la tabla «Ventas a público por marca» del informe. Las filas de modelos son opcionales y vienen del «Ranking modelos más vendidos», columna «Mes». Sin ellas, la pizarra de modelos queda vacía.

## Cómo cargar el archivo

1. Instale la receta y escriba en `marcas_propias` las marcas del cliente.
2. En la pizarra «Preparación», arrastre el CSV a la fuente «Ventas del informe ANAC» y ejecute la preparación.
3. Cada mes, agregue al CSV las filas del nuevo informe y cárguelo de nuevo.

Mientras no cargue un archivo, la receta muestra datos de ejemplo con marcas ficticias.

## Parámetros

| Parámetro | Por defecto | Uso |
| --- | --- | --- |
| `marcas_propias` | vacío | Marcas del cliente separadas por coma, escritas como en el archivo; mayúsculas y minúsculas dan igual. Vacío: todas las marcas cuentan como competencia. |

## Tablas que publica

| Tabla | Una fila es |
| --- | --- |
| `anac_participacion` | Una marca en un segmento y un mes, con sus unidades, su participación y sus cambios. El segmento Total es el mercado completo. |
| `anac_modelos` | Un modelo del ranking en un mes, con sus unidades y su puesto en el segmento. |

## Indicadores

| Indicador | Fórmula |
| --- | --- |
| Participación | Unidades de la marca / unidades del segmento en el mes × 100. En Total, sobre todo el mercado. |
| Cambio frente al mes anterior | Participación del mes − participación del mes anterior, en puntos. |
| Promedio de 3 meses | Promedio de la participación de los 3 meses anteriores. Vacío si el archivo no tiene esos meses. |
| Cambio frente al promedio de 3 meses | Participación del mes − promedio de 3 meses, en puntos. |
| Participación propia en el año | Unidades de las marcas propias de enero al último mes / unidades del mercado en esos meses × 100. |
| Para las marcas propias | En contra (punto rojo): una marca propia que baja o un competidor que sube. A favor (punto verde): lo contrario. No es una cifra: lo que gana un competidor puede salir de cualquier otra marca. |

Los cambios se calculan con las participaciones redondeadas a 1 decimal, así que un cambio es la resta de las cifras que se muestran.

Una marca sin fila en un mes vendió 0 unidades en ese segmento: su participación de ese mes es 0 %.

## Pizarras

| Pizarra | Muestra |
| --- | --- |
| Resumen | Unidades del mes y del año, participación de las marcas propias en el mes y en el año, unidades por segmento y la tabla de las marcas propias del último mes, de la mayor caída a la mayor subida. |
| Participación por segmento | Participación de las 15 marcas que más venden en cada segmento, el ranking de cada segmento y las marcas que cambian más de 1 punto, con un punto rojo si van en contra de las marcas propias y verde si van a favor. |
| Tendencia por marca | Participación mes a mes de las 4 marcas que más venden en el año y de las marcas propias sumadas, en el total y en cada segmento. |
| Modelos más vendidos | Ranking de modelos del último mes por segmento, con las unidades del mes anterior. |

En los rankings, las marcas propias van en naranjo y la competencia en azul.

## Controles

| Control | Severidad | Hallazgo |
| --- | --- | --- |
| Marca propia pierde más de 1 punto en un segmento | Crítico | En el último mes, una marca propia queda más de 1 punto bajo su promedio de 3 meses en un segmento |
| Competidor gana 2 puntos o más en un segmento | Aviso | En el último mes, una marca de la competencia vende 200 unidades o más en un segmento y queda 2 puntos o más sobre su promedio de 3 meses. La fila OTROS no cuenta. |

## Qué no puede concluir

- ANAC cuenta un vehículo el mes en que se inscribe, no cuando se factura ni cuando se entrega.
- El informe no trae precios, montos ni descuentos: la receta mide unidades, no ingresos.
- No trae concesionarios, canales de venta ni stock.
- Cubre vehículos livianos y medianos. Camiones y buses no están.
- El ranking trae solo los 20 modelos más vendidos del año en cada segmento. Un modelo fuera del ranking no aparece ese mes, así que la suma de sus meses no es su total del año.
- ANAC a veces corrige meses anteriores en el acumulado del año. La receta usa la cifra publicada en el informe de cada mes.
- Los segmentos y los nombres de marca son los de ANAC.

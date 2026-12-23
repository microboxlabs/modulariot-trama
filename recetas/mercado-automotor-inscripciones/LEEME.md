# Mercado automotor: inscripciones por región y segmento

Lee el detalle mensual de inscripciones de vehículos nuevos que entrega un proveedor de datos y mide la participación de las marcas propias frente a la competencia.

## Preguntas que responde

- ¿Qué participación tienen las marcas propias en cada región y segmento, y dónde cayó?
- ¿Qué marca de la competencia ganó participación donde caen las marcas propias?
- ¿Qué segmentos crecen en cada región este año?
- ¿Cómo cambia la mezcla de versiones dentro de cada modelo propio?

## Qué lee del archivo

Un archivo CSV separado por punto y coma, con la primera fila de nombres de columna:

| Columna | Contenido |
| --- | --- |
| Año | Año de la inscripción, como 2026 |
| Mes | Mes de la inscripción, de 1 a 12 |
| Región | Región de la inscripción |
| Marca | Marca del vehículo |
| Modelo | Modelo |
| Versión | Versión del modelo, como 2.2 DIESEL MT |
| Segmento | Segmento del vehículo, como SUV o PICK UP |
| Inscripciones | Vehículos nuevos inscritos |

Trama acepta el archivo en UTF-8 o Latin-1. Los nombres de las columnas deben ser los de la tabla, con sus tildes.

Trama lee el archivo solo al preparar los datos: cuando usted lo carga o ejecuta la preparación o, en la ejecución programada, en cada ejecución. Las pizarras leen las tablas publicadas.

## Qué debe pedir al proveedor

El detalle mensual de inscripciones de vehículos nuevos con las ocho columnas de la tabla anterior. Pida al menos los últimos 12 meses más los meses que se comparan: con el valor por defecto, 15 meses. Para medir el año completo, pida desde enero del año anterior.

No hace falta un usuario ni un permiso en otro sistema. El archivo queda en la carpeta del proyecto.

| Dónde | Qué hacer |
| --- | --- |
| Trama | Arrastre el archivo a la fuente «Inscripciones del proveedor» en la pizarra «Preparación». |
| Ejecución programada | Indique la ruta del archivo en `files.inscripciones` de la receta. Cada ejecución lee el archivo de esa ruta. |

Al instalar la receta, la fuente trae 46 filas de ejemplo para que las pizarras muestren algo antes de cargar el archivo. La tarjeta de la fuente las marca como «Ejemplo».

## Parámetros

| Parámetro | Por defecto | Uso |
| --- | --- | --- |
| `marcas_propias` | ORVIK, TARUKA, MIRLO | Marcas propias, separadas por coma y escritas como en el archivo. Las demás cuentan como competencia. |
| `umbral_puntos` | 2 | Puntos de participación que las marcas propias pierden, o que un competidor gana, para generar un hallazgo. |
| `mercado_minimo` | 2000 | Inscripciones mínimas de una región en un segmento en los meses comparados. Las celdas más chicas no generan hallazgos y quedan en blanco en las pizarras. |
| `meses_ventana` | 3 | Últimos meses del archivo que se comparan con los mismos meses del año anterior. |

## Tablas que publica

| Tabla | Una fila es |
| --- | --- |
| `ins_inscripciones` | Un mes, región, segmento, marca, modelo y versión, con el período al que pertenece |
| `ins_celdas` | Una región en un segmento: mercado, marcas propias, participación y su cambio, y el año hasta el último mes |
| `ins_marcas` | Una marca en una región y segmento: su participación y su cambio |
| `ins_mezcla` | Una versión de un modelo: su parte de las inscripciones del modelo y su cambio |
| `ins_totales` | Un mes del archivo: filas e inscripciones leídas |

Una celda es una región en un segmento, como SUV en BIOBIO.

## Indicadores

| Indicador | Fórmula | Referencia |
| --- | --- | --- |
| Participación de las marcas propias | Inscripciones de las marcas propias / inscripciones de todas las marcas de la celda | Participación de mercado en unidades |
| Cambio de participación | Participación en los últimos meses − participación en los mismos meses del año anterior, en puntos porcentuales | Comparación interanual del mismo período, que evita el efecto de la estacionalidad |
| Variación del año | Inscripciones de enero al último mes / las de los mismos meses del año anterior − 1 | Variación acumulada del año, como la publican los informes mensuales del mercado automotor |
| Mezcla de versiones | Inscripciones de la versión / inscripciones del modelo | Mezcla de producto dentro de un modelo |

El último mes del archivo es el corte. Con `meses_ventana` 3 y corte en noviembre de 2026, se comparan septiembre a noviembre de 2026 con septiembre a noviembre de 2025.

## Controles

| Control | Severidad | Hallazgo |
| --- | --- | --- |
| Regiones y segmentos donde cae la participación propia | Crítico | Celda donde las marcas propias perdieron más de `umbral_puntos` puntos, con un mercado de `mercado_minimo` inscripciones o más |
| Competidores que ganan donde cae la participación propia | Aviso | Marca de la competencia que ganó más de `umbral_puntos` puntos en una celda del control anterior |

## Supuestos y límites

- Las marcas, modelos, versiones, regiones y segmentos se comparan en mayúsculas y sin espacios al inicio ni al final.
- Si el archivo no trae los mismos meses del año anterior, la participación anterior queda vacía y no hay hallazgos.
- La receta no corrige cambios de nombre de un modelo o una versión entre un año y otro. Un nombre nuevo cuenta como otra versión.
- Las filas repetidas de un mismo mes, región, marca, modelo, versión y segmento se suman.
- El segmento es el que trae el archivo. La receta no reclasifica modelos.

## Columnas propias

Si el proveedor agrega columnas, como comuna o combustible, Trama las lee pero la receta no las usa. Para usar una:

1. En la pizarra «Preparación», agregue la columna a las columnas esperadas de la fuente.
2. Agréguela al paso `inscripciones_limpias` y a los pasos que agrupan, por ejemplo `celdas` para medir por comuna.
3. Ejecute la preparación. Las pizarras pueden agrupar por la nueva columna.

## Totales para conciliar con el sistema

La tabla `ins_totales` y la parte inferior de la pizarra «Resumen» muestran, por mes, las inscripciones y las filas leídas del archivo, y cuántas regiones, marcas y modelos trae. Compare las inscripciones de cada mes con el total mensual del informe del proveedor. Una diferencia indica un archivo incompleto o filas repetidas.

## Datos personales

El archivo trae solo totales de inscripciones por región, marca, modelo y versión. No trae nombres, RUT, patentes ni direcciones.

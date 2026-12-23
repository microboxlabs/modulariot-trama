# Embudo de ventas en Salesforce

Sigue las oportunidades y los prospectos de Salesforce desde el primer contacto hasta la venta, por concesionario y por origen.

## Preguntas que responde

- ¿Qué parte de las oportunidades cerradas se gana cada año, por tipo de venta y por origen?
- ¿Qué concesionarios convierten en venta menos pruebas de manejo que el resto de la red?
- ¿Qué cotizaciones llevan semanas sin avanzar y de qué concesionarios son?
- ¿Qué oportunidades pasaron su fecha de cierre a una fecha posterior tres veces o más en el trimestre?
- ¿Cuánto tardan los vendedores en llamar a un prospecto según su origen, y cuántos prospectos nunca se llaman?
- ¿Cuántos días tarda en cerrarse una venta ganada, en cada tipo de venta?

## Qué lee de Salesforce

| Fuente | Objeto | Campos y filtro |
| --- | --- | --- |
| Oportunidades | `Opportunity` | Id, Name, Type, StageName, Probability, Amount, CloseDate, CreatedDate, IsClosed, IsWon, LeadSource, OwnerId, PartnerAccountId, LastStageChangeDate, LastModifiedDate, el Name del vendedor (`Owner`), y Name y BillingState de la cuenta socia (`PartnerAccount`). Las cerradas desde `desde` y todas las abiertas. |
| Historial de oportunidades | `OpportunityHistory` | OpportunityId, CreatedDate, StageName, CloseDate, PrevCloseDate, de las mismas oportunidades. |
| Prospectos | `Lead` | Id, LeadSource, Status, IsConverted, ConvertedDate, CreatedDate, FirstCallDateTime, OwnerId, PartnerAccountId, el Name del vendedor (`Owner`) y el Name de la cuenta socia. Los creados desde `desde`. |

La cuenta socia es el concesionario que atiende la oportunidad o el prospecto.

Datos personales: la receta lee el nombre del vendedor dueño de cada oportunidad y de cada prospecto. No lee nombres, correos ni teléfonos de prospectos, contactos ni clientes, ni la cuenta del cliente (`AccountId`). Las pizarras identifican a un prospecto por su Id.

Trama lee Salesforce solo al preparar los datos: cuando usted ejecuta la preparación o, en la ejecución programada, una vez al día. Las pizarras leen las tablas publicadas, nunca Salesforce. Cada preparación usa una solicitud de la API diaria por cada 2.000 filas leídas, más unas pocas para leer los campos de cada objeto.

## Qué debe configurar en Salesforce

1. Cree un usuario de integración solo para Trama, con el permiso «API habilitada» (API Enabled).
2. Dele lectura en `Opportunity`, `Lead` y `Account`, y lectura de los campos de la tabla anterior. El historial se lee con el permiso de `Opportunity`.
3. Dele «Ver todo» (View All) en esos tres objetos. Sin ese permiso, el usuario ve solo los registros que se le comparten y los totales quedan incompletos.
4. Cree una aplicación externa (External Client App) o una aplicación conectada con el flujo de credenciales de cliente (client credentials). Elija al usuario de integración como usuario de ejecución (Run As).
5. En Trama, cree una conexión Salesforce con estos datos:

| Dato | Valor |
| --- | --- |
| Dirección | Su dominio de Salesforce (My Domain), como `https://miempresa.my.salesforce.com` |
| Credencial | OAuth2 con credenciales de cliente, enviadas en el cuerpo |
| URL del token | `https://miempresa.my.salesforce.com/services/oauth2/token` |
| Client ID y Client Secret | La clave y el secreto de consumidor de la aplicación (Consumer Key y Consumer Secret) |

No use el flujo de usuario y contraseña: Salesforce lo retira el 20 de febrero de 2027.

En la ejecución programada, enlace el rol `crm` de la receta a esa conexión: `connections = { crm = "salesforce" }`.

## Parámetros

| Parámetro | Por defecto | Uso |
| --- | --- | --- |
| `desde` | 2025-01-01 | Primera fecha de cierre de las oportunidades cerradas y de creación de los prospectos. Las oportunidades abiertas se leen todas. |
| `etapa_prueba` | Prueba de manejo | Valor de StageName de la etapa en que el cliente prueba el vehículo. |
| `etapa_cotizacion` | Cotización | Valor de StageName de una oportunidad cotizada. |
| `dias_cotizacion` | 30 | Días sin cambio de etapa desde los que una cotización está detenida. |
| `veces_postergacion` | 3 | Veces que la fecha de cierre pasa a una fecha posterior en el trimestre para contar la oportunidad como postergada. |
| `minimo_pruebas` | 30 | Pruebas de manejo cerradas que necesita un concesionario para evaluarlo. |
| `horas_llamada` | 24 | Horas desde la creación del prospecto en que debe recibir su primera llamada. |
| `estado_descartado` | Descartado | Valor de Status de un prospecto que no se seguirá. Esos prospectos no cuentan como sin llamar. |
| `minimo_concesionario` | 5 | Cotizaciones detenidas, oportunidades postergadas o prospectos sin llamar que debe sumar un concesionario para generar un hallazgo. |

## Tablas que publica

| Tabla | Una fila es |
| --- | --- |
| `emb_oportunidades` | Una oportunidad, con su tipo, concesionario, etapa, monto, fechas, postergaciones y si está detenida |
| `emb_concesionarios` | Un concesionario, o «Venta directa»: oportunidades que llegaron a prueba de manejo, a cotización y a venta, pruebas de manejo que terminan en venta, tasa del resto de la red, cotizaciones detenidas, oportunidades postergadas y prospectos sin llamar |
| `emb_prospectos` | Un prospecto, con su origen, concesionario, estado y horas hasta la primera llamada |
| `emb_origenes` | Un origen de prospectos: mediana de horas hasta la primera llamada, nunca llamados y convertidos |
| `emb_totales` | Un objeto leído: filas, monto y fechas de creación primera y última |

## Indicadores

| Indicador | Fórmula |
| --- | --- |
| Tasa de cierre | Oportunidades ganadas / oportunidades cerradas, por año de la fecha de cierre (`CloseDate`) |
| Venta después de prueba de manejo | Oportunidades cerradas que pasaron por `etapa_prueba` y se ganaron / todas las cerradas que pasaron por esa etapa. El resto de la red suma los demás concesionarios. |
| Cotización detenida | Oportunidad abierta en `etapa_cotizacion` con más de `dias_cotizacion` días desde `LastStageChangeDate` hasta la fecha de corte |
| Postergación de la fecha de cierre | Fila del historial con `CloseDate` posterior a `PrevCloseDate`, en una etapa abierta, creada desde el inicio del trimestre de la fecha de corte |
| Horas hasta la primera llamada | `FirstCallDateTime` − `CreatedDate` del prospecto. La mediana usa los prospectos llamados. |
| Nunca llamados | Prospectos sin `FirstCallDateTime` / todos los prospectos |
| Días hasta cerrar una venta | `CloseDate` − fecha de creación de las oportunidades ganadas, en mediana |

## Controles

Cada hallazgo es un concesionario, o la venta directa. El mensaje dice cuántos casos tiene y, en las oportunidades, su monto. Las pizarras «Oportunidades» y «Prospectos» listan cada caso.

| Control | Severidad | Hallazgo |
| --- | --- | --- |
| Concesionarios que no convierten las pruebas de manejo | Crítico | Concesionario con al menos `minimo_pruebas` pruebas cerradas que vende en menos de la mitad que el resto de la red |
| Concesionarios con cotizaciones detenidas | Aviso | `minimo_concesionario` cotizaciones abiertas o más con más de `dias_cotizacion` días sin cambio de etapa |
| Concesionarios con fechas de cierre postergadas | Aviso | `minimo_concesionario` oportunidades abiertas o más con `veces_postergacion` postergaciones o más en el trimestre |
| Concesionarios con prospectos sin primera llamada | Aviso | `minimo_concesionario` prospectos o más no convertidos, con estado distinto de `estado_descartado` y sin llamada después de `horas_llamada` horas |

## Supuestos y límites

- La fecha de corte es el último cambio que trae Salesforce: la última modificación de una oportunidad, o la última creación o primera llamada de un prospecto.
- Las fechas y horas se cuentan en UTC, como las entrega Salesforce.
- El tipo de venta es el campo `Type` de la oportunidad, como Particular o Flota.
- Una oportunidad sin cuenta socia figura como «Venta directa». Un prospecto sin cuenta socia figura como «Sin concesionario».
- La venta después de prueba de manejo usa todas las oportunidades cerradas desde `desde`.
- Las etapas cerradas son las de las oportunidades con `IsClosed` verdadero.
- Si la organización usa varias monedas, `Amount` viene en la moneda de cada oportunidad y la receta lo suma sin convertir.

## Campos propios

`FirstCallDateTime` guarda la hora de la primera llamada a un prospecto. No es un campo estándar de Salesforce. Si su organización registra esa hora en otro campo, por ejemplo uno terminado en `__c`:

1. En la pizarra «Preparación», cambie `FirstCallDateTime` por ese campo en la consulta de la fuente «Prospectos» y en sus columnas esperadas.
2. Cambie el mismo nombre en el paso `prospectos_estado`.
3. Ejecute la preparación.

Los nombres de las etapas y de los estados cambian entre organizaciones. Ajústelos en los parámetros `etapa_prueba`, `etapa_cotizacion` y `estado_descartado`.

## Totales para conciliar con el sistema

La tabla `emb_totales` y la parte inferior de la pizarra «Resumen» muestran las filas leídas de cada objeto y el monto total de las oportunidades. Compárelos con un informe de Salesforce con los mismos filtros: oportunidades cerradas desde `desde` más las abiertas, y prospectos creados desde esa fecha.

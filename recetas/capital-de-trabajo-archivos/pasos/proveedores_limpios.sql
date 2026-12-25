select
  cast("Sociedad" as varchar) as sociedad,
  cast("Proveedor" as varchar) as proveedor,
  cast("Nombre 1" as varchar) as proveedor_nombre,
  cast("Clase de documento" as varchar) as clase,
  cast("Nº documento" as varchar) as documento,
  cast("Ejercicio" as varchar) as ejercicio,
  cast("Posición" as varchar) as posicion,
  coalesce(try_cast("Fecha de contabilización" as date), cast(try_strptime(cast("Fecha de contabilización" as varchar), '%d.%m.%Y') as date)) as contabilizado,
  coalesce(try_cast("Vencimiento neto" as date), cast(try_strptime(cast("Vencimiento neto" as varchar), '%d.%m.%Y') as date)) as vencimiento,
  coalesce(try_cast("Fecha de compensación" as date), cast(try_strptime(cast("Fecha de compensación" as varchar), '%d.%m.%Y') as date)) as compensado,
  case
    when typeof("Importe en ML") = 'VARCHAR' then
      (case when contains(cast("Importe en ML" as varchar), '-') then -1 else 1 end)
      * try_cast(replace(replace(replace(replace(cast("Importe en ML" as varchar), '-', ''), ' ', ''), '.', ''), ',', '.') as decimal(18, 2))
    else try_cast("Importe en ML" as decimal(18, 2))
  end as monto,
  cast("Moneda local" as varchar) as moneda,
  cast("Referencia" as varchar) as referencia,
  list_contains(string_split(replace('{{clases_factura_proveedor}}', ' ', ''), ','), cast("Clase de documento" as varchar)) as es_factura
from partidas_proveedores

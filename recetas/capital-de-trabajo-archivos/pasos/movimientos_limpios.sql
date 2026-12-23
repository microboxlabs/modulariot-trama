select
  cast("Material" as varchar) as material,
  cast("Texto breve de material" as varchar) as material_texto,
  cast("Centro" as varchar) as centro,
  nullif(trim(cast("Lote" as varchar)), '') as lote,
  cast("Clase de movimiento" as varchar) as clase_movimiento,
  cast("Documento material" as varchar) as documento,
  cast("Posición" as varchar) as posicion,
  coalesce(try_cast("Fecha de contabilización" as date), cast(try_strptime(cast("Fecha de contabilización" as varchar), '%d.%m.%Y') as date)) as contabilizado,
  case
    when typeof("Cantidad") = 'VARCHAR' then
      (case when contains(cast("Cantidad" as varchar), '-') then -1 else 1 end)
      * try_cast(replace(replace(replace(replace(cast("Cantidad" as varchar), '-', ''), ' ', ''), '.', ''), ',', '.') as decimal(18, 3))
    else try_cast("Cantidad" as decimal(18, 3))
  end as cantidad,
  case
    when typeof("Importe ML") = 'VARCHAR' then
      (case when contains(cast("Importe ML" as varchar), '-') then -1 else 1 end)
      * try_cast(replace(replace(replace(replace(cast("Importe ML" as varchar), '-', ''), ' ', ''), '.', ''), ',', '.') as decimal(18, 2))
    else try_cast("Importe ML" as decimal(18, 2))
  end as valor,
  cast("Moneda" as varchar) as moneda,
  list_contains(string_split(replace('{{movimientos_costo_venta}}', ' ', ''), ','), cast("Clase de movimiento" as varchar)) as es_costo_venta
from movimientos_material

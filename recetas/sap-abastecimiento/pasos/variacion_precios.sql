with historia as (
  select
    p.*,
    lag(p.pedido) over w as pedido_anterior,
    lag(p.fecha_pedido) over w as fecha_anterior,
    lag(p.precio_unitario) over w as precio_anterior
  from posiciones_pedido p
  where p.material is not null
  window w as (partition by p.material, p.centro, p.moneda order by p.fecha_pedido, p.pedido, p.posicion)
)
select
  h.pedido,
  h.posicion,
  h.proveedor,
  s.SupplierName as proveedor_nombre,
  h.fecha_pedido,
  h.material,
  h.texto,
  h.centro,
  h.moneda,
  h.cantidad,
  h.precio_unitario,
  h.pedido_anterior,
  h.fecha_anterior,
  h.precio_anterior,
  round(100 * (h.precio_unitario / h.precio_anterior - 1), 1) as variacion_pct,
  h.precio_unitario > h.precio_anterior * (1 + {{umbral_alza_pct}} / 100.0) as alza,
  case when h.precio_unitario > h.precio_anterior * (1 + {{umbral_alza_pct}} / 100.0)
       then (h.precio_unitario - h.precio_anterior) * h.cantidad else 0 end as sobrecosto,
  {{umbral_alza_pct}} as umbral_pct,
  year(h.fecha_pedido) as anio,
  year(h.fecha_pedido) = year(k.corte) as anio_corte
from historia h
cross join fecha_corte k
left join proveedores_sap s on s.Supplier = h.proveedor
where h.precio_anterior is not null

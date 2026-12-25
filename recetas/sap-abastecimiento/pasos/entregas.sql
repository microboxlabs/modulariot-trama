select
  p.proveedor,
  s.SupplierName as proveedor_nombre,
  p.pedido,
  p.posicion,
  p.centro,
  p.material,
  p.texto,
  p.valor_neto,
  r.fecha_prevista,
  e.primera_entrada as fecha_entrada,
  e.documento_entrada,
  date_diff('day', r.fecha_prevista, e.primera_entrada) as dias_atraso,
  date_diff('day', r.fecha_prevista, e.primera_entrada) > {{tolerancia_dias}} as atrasada,
  year(e.primera_entrada) || '-S' || case when month(e.primera_entrada) <= 6 then '1' else '2' end as semestre,
  make_date(year(e.primera_entrada), case when month(e.primera_entrada) <= 6 then 1 else 7 end, 1) as inicio_semestre
from posiciones_pedido p
join entradas_pedido e using (pedido, posicion)
join repartos r using (pedido, posicion)
left join proveedores_sap s on s.Supplier = p.proveedor
where e.cantidad_recibida > 0

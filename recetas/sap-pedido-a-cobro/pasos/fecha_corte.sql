select greatest(
  (select max(creado) from pedidos_limpios),
  (select max(contabilizado) from partidas_limpias)
) as corte

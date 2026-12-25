select greatest(
  (select max(contabilizado) from partidas),
  (select max(fecha) from movimientos)
) as corte

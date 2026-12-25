select
  greatest(
    (select max(contabilizado) from clientes_limpios),
    (select max(contabilizado) from proveedores_limpios),
    (select max(contabilizado) from movimientos_limpios)
  ) as corte,
  (select min(contabilizado) from clientes_limpios) as primera_partida_cliente,
  (select min(contabilizado) from movimientos_limpios) as primer_movimiento

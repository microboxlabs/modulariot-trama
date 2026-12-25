select
  origen,
  count(*) as prospectos,
  count(*) filter (where llamado) as llamados,
  round(median(horas_primera_llamada), 1) as mediana_horas,
  round(100.0 * count(*) filter (where not llamado) / count(*), 1) as pct_sin_llamar,
  round(100.0 * count(*) filter (where llamado and horas_primera_llamada <= {{horas_llamada}}) / count(*), 1) as pct_a_tiempo,
  count(*) filter (where convertido) as convertidos,
  round(100.0 * count(*) filter (where convertido) / count(*), 1) as pct_convertidos,
  count(*) filter (where sin_llamar) as esperando
from prospectos_estado
group by origen

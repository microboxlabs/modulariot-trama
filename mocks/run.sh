#!/usr/bin/env bash
# Starts, stops and checks the local simulators of Salesforce, SAP, Odoo and ModularIoT events.
# Usage: mocks/run.sh [start|stop|status|restart] [--data DIR]
set -euo pipefail

MOCKS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE="${MOCKS_STATE:-$MOCKS/.estado}"
DEFAULT_DATA="$MOCKS/datos"
DATA="${MOCKS_DATA:-$DEFAULT_DATA}"
PY="${PYTHON:-python3}"
HOST=127.0.0.1
NAMES=""
for name in salesforce sap odoo events; do
  [ -f "$MOCKS/servers/$name.py" ] && NAMES="$NAMES $name"
done

command="start"
while [ $# -gt 0 ]; do
  case "$1" in
    start|stop|status|restart) command="$1" ;;
    --data) DATA="$2"; shift ;;
    --data=*) DATA="${1#--data=}" ;;
    -h|--help)
      echo "Usage: mocks/run.sh [start|stop|status|restart] [--data DIR]"
      echo "Environment: MOCKS_DATA (data folder), MOCKS_STATE (logs and pids), MOCKS_NOW (fixed time for"
      echo "Salesforce date literals), MOCKS_<NAME>_PORT, PYTHON."
      exit 0 ;;
    *) echo "run.sh: unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done
DATA="$(cd "$DATA" 2>/dev/null && pwd || echo "$DATA")"

port_of() {
  case "$1" in
    salesforce) echo "${MOCKS_SALESFORCE_PORT:-18081}" ;;
    sap) echo "${MOCKS_SAP_PORT:-18082}" ;;
    odoo) echo "${MOCKS_ODOO_PORT:-18083}" ;;
    events) echo "${MOCKS_EVENTS_PORT:-18084}" ;;
  esac
}

data_of() {
  if [ -f "$DATA/$1/schema.json" ]; then
    echo "$DATA/$1"
  else
    echo "$MOCKS/tests/fixtures/$1"
  fi
}

generate_data() {
  local name missing=0
  [ "$DATA" = "$DEFAULT_DATA" ] && [ -f "$MOCKS/generar/generar.py" ] || return 0
  for name in $NAMES; do
    [ "$name" = events ] || [ -f "$DATA/$name/schema.json" ] || missing=1
  done
  [ "$missing" -eq 1 ] || return 0
  echo "Generando datos de prueba (una vez)…"
  if ! "$PY" "$MOCKS/generar/generar.py" >"$STATE/generar.log" 2>&1; then
    echo "run.sh: the data generator failed. Last lines of $STATE/generar.log:" >&2
    tail -n 15 "$STATE/generar.log" >&2
    exit 1
  fi
}

pid_of() {
  local file="$STATE/$1.pid" pid
  [ -f "$file" ] || return 1
  pid="$(cat "$file")"
  if kill -0 "$pid" 2>/dev/null; then
    case "$(ps -p "$pid" -o command= 2>/dev/null)" in
      *"servers.$1"*) echo "$pid"; return 0 ;;
    esac
  fi
  rm -f "$file"
  return 1
}

answers() {
  "$PY" - "$1" <<'EOF'
import sys, urllib.request, urllib.error
try:
    urllib.request.urlopen(f"http://127.0.0.1:{sys.argv[1]}/", timeout=2)
except urllib.error.HTTPError:
    pass
except OSError:
    sys.exit(1)
EOF
}

start_one() {
  local name="$1" port log pid
  port="$(port_of "$name")"
  log="$STATE/$name.log"
  if pid="$(pid_of "$name")"; then
    echo "$name: already running (pid $pid)"
    return 0
  fi
  set -- --host "$HOST" --port "$port"
  case "$name" in
    events) set -- "$@" --state "$STATE" ;;
    *) set -- "$@" --data "$(data_of "$name")" ;;
  esac
  if [ "$name" = salesforce ] && [ -n "${MOCKS_NOW:-}" ]; then
    set -- "$@" --now "$MOCKS_NOW"
  fi
  PYTHONPATH="$MOCKS${PYTHONPATH:+:$PYTHONPATH}" nohup "$PY" -u -m "servers.$name" "$@" >>"$log" 2>&1 &
  echo $! >"$STATE/$name.pid"
}

wait_one() {
  local name="$1" port tries=0
  port="$(port_of "$name")"
  until answers "$port"; do
    if ! pid_of "$name" >/dev/null; then
      echo "$name: did not start. Last lines of $STATE/$name.log:" >&2
      tail -n 15 "$STATE/$name.log" >&2
      return 1
    fi
    tries=$((tries + 1))
    if [ "$tries" -gt 240 ]; then
      echo "$name: not answering on port $port after 60 s" >&2
      return 1
    fi
    sleep 0.25
  done
}

row() {
  printf '  %-11s %-46s %s\n' "$1" "$2" "$3"
}

start() {
  if ! "$PY" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 12) else 1)' 2>/dev/null; then
    echo "run.sh: needs Python 3.12 or newer (found: $("$PY" --version 2>&1)). Set PYTHON to another interpreter." >&2
    exit 1
  fi
  mkdir -p "$STATE"
  generate_data
  local name failed=0
  for name in $NAMES; do
    start_one "$name"
  done
  for name in $NAMES; do
    wait_one "$name" || failed=1
  done
  [ "$failed" -eq 0 ] || exit 1
  for name in $NAMES; do
    [ "$name" = events ] && continue
    case "$(data_of "$name")" in
      "$MOCKS/tests/fixtures/"*) echo "note: $DATA/$name has no schema.json; $name serves the test fixtures" ;;
    esac
  done
  echo
  echo "Simulators running. Logs and pids: $STATE"
  echo
  printf '  %-11s %-46s %s\n' "System" "Address" "Credentials"
  for name in $NAMES; do
    case "$name" in
      salesforce) row Salesforce "http://$HOST:$(port_of salesforce)" \
        "client credentials: client id trama-demo, secret demo-secret" ;;
      sap) row SAP "http://$HOST:$(port_of sap)/sap/opu/odata/sap/" "Basic TRAMA_DEMO / demo-secret, sap-client 100" ;;
      odoo) row Odoo "http://$HOST:$(port_of odoo)" "database demo, login demo@example.com, API key demo-secret" ;;
      events) row Events "http://$HOST:$(port_of events)" "Authorization: Bearer demo-m2m; live page at /" ;;
    esac
  done
  echo
  echo "Stop them with: mocks/run.sh stop"
}

stop() {
  local name pid tries
  for name in $NAMES; do
    if pid="$(pid_of "$name")"; then
      kill "$pid" 2>/dev/null || true
      tries=0
      while kill -0 "$pid" 2>/dev/null && [ "$tries" -lt 20 ]; do
        sleep 0.25
        tries=$((tries + 1))
      done
      kill -9 "$pid" 2>/dev/null || true
      rm -f "$STATE/$name.pid"
      echo "$name: stopped"
    else
      echo "$name: not running"
    fi
  done
}

status() {
  local name pid port code=0
  for name in $NAMES; do
    port="$(port_of "$name")"
    if pid="$(pid_of "$name")"; then
      if answers "$port"; then
        echo "$name: running (pid $pid) on http://$HOST:$port"
      else
        echo "$name: running (pid $pid) but not answering on port $port"
        code=1
      fi
    else
      echo "$name: stopped"
      code=1
    fi
  done
  return "$code"
}

case "$command" in
  start) start ;;
  stop) stop ;;
  status) status ;;
  restart) stop; start ;;
esac

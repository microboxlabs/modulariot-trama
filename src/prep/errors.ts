import type { PrepError } from "./types";

const ERROR_TEXT: Record<string, string> = {
  syntax: "El código SQL tiene un error de escritura.",
  not_one_select: "El código tiene que ser una sola consulta select.",
  unknown_input: "El código lee una entrada que este paso no tiene.",
  unknown_column: "El código nombra una columna que no existe.",
  unknown_table: "El código nombra una tabla que no existe.",
  unknown_main: "La entrada principal no es una de las entradas del paso.",
  type_mismatch: "Una columna tiene un tipo que no sirve para esta operación.",
  unknown_sheet: "Esa hoja no existe en el archivo.",
  bad_header_row: "Esa fila de encabezados no existe en el archivo.",
  empty_file: "El archivo está vacío.",
  wrong_format: "El archivo no tiene el formato que dice su extensión.",
  unsupported_format: "Trama no lee este tipo de archivo.",
  bad_option: "Una opción de lectura no es válida.",
  engine_missing: "Falta el motor de datos.",
  python_missing: "Falta Python para ejecutar este paso.",
  engine: "El motor de datos no pudo terminar este paso.",
  timeout: "Este paso tardó demasiado y se detuvo.",
  source_needs_query: "Esta fuente necesita un nodo de consulta conectado.",
  source_has_input: "Una fuente no recibe entradas.",
  step_needs_input: "Este paso necesita al menos una entrada.",
  table_one_input: "Una tabla recibe exactamente una entrada.",
  table_has_output: "Una tabla no alimenta otros nodos de preparación.",
  table_name_taken: "Otra pizarra del proyecto ya publica una tabla con este nombre.",
  duplicate_name: "Otro nodo de esta pizarra tiene el mismo nombre.",
  bad_name: "El nombre usa letras que no se permiten.",
  cycle: "Los nodos forman un círculo: uno termina alimentándose a sí mismo.",
  invalid_spec: "La definición de este nodo tiene errores.",
  not_found: "No se encontró el archivo.",
  io: "No se pudo leer o escribir en la carpeta del proyecto.",
  busy: "Ya hay una ejecución en curso en esta pizarra.",
};

/** The Spanish sentence of an engine error; its English message is the detail. */
export const errorText = (e: PrepError): string => ERROR_TEXT[e.code] ?? "No se pudo completar este paso.";

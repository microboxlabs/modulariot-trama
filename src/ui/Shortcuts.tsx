import { Modal } from "./Modal";

const MAC = /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = MAC ? "⌘" : "Ctrl";
const SHIFT = MAC ? "⇧" : "Mayús";
const DEL = MAC ? "⌫" : "Supr";

const GROUPS: { title: string; rows: [string, string[]][] }[] = [
  {
    title: "Notas",
    rows: [
      ["Crear una nota", ["Doble clic en el lienzo"]],
      ["Agregar componente", [`${MOD} I`, "Clic derecho en el lienzo"]],
      ["Menú de la pizarra", ["Clic derecho en el lienzo", `${SHIFT} F10`]],
      ["Editar el texto", ["Doble clic en la nota", "Enter"]],
      ["Terminar de editar", ["Esc", `${MOD} Enter`]],
      ["Duplicar", [`${MOD} D`]],
      ["Copiar y pegar", [`${MOD} C`, `${MOD} V`]],
      ["Eliminar", [DEL]],
    ],
  },
  {
    title: "Selección",
    rows: [
      ["Añadir o quitar de la selección", [`${SHIFT} clic`]],
      ["Seleccionar por área", ["Arrastrar en el lienzo vacío"]],
      ["Seleccionar todo", [`${MOD} A`]],
      ["Quitar la selección", ["Esc"]],
      ["Mover 1 px / 10 px", ["Flechas", `${SHIFT} flechas`]],
    ],
  },
  {
    title: "IA",
    rows: [
      ["Escribirle a tu IA", ["/", `${MOD} L`]],
      ["Agregar la selección a la conversación", [`${SHIFT} ${MOD} L`, "Clic derecho en el nodo"]],
      ["Enviar", ["Enter"]],
      ["Volver a la pizarra", ["Esc"]],
    ],
  },
  {
    title: "Vista",
    rows: [
      ["Buscar en Trama", [`${MOD} K`]],
      ["Buscar una unidad en el mapa seleccionado", [`${MOD} F`]],
      ["Desplazar", ["Espacio + arrastrar", "Botón central", "Dos dedos"]],
      ["Acercar / alejar", [`${MOD} +`, `${MOD} −`, "Pellizcar"]],
      ["Ajustar a la pantalla", [`${MOD} 0`]],
      ["Modo vista / Editar", [`${SHIFT} ${MOD} E`]],
      ["Pantalla completa", [`${SHIFT} ${MOD} F`]],
      ["Salir de pantalla completa", ["Esc"]],
      ["Deshacer", [`${MOD} Z`]],
      ["Rehacer", [`${SHIFT} ${MOD} Z`, `${MOD} Y`]],
    ],
  },
];

export function Shortcuts({ onClose }: { onClose: () => void }) {
  return (
    <Modal label="Atajos de teclado" className="sheet" onClose={onClose}>
      <h2 data-autofocus="" tabIndex={-1}>
        Atajos de teclado
      </h2>
      {GROUPS.map((g) => (
        <section key={g.title} className="shortcut-group">
          <h3>{g.title}</h3>
          <dl>
            {g.rows.map(([label, keys]) => (
              <div key={label} className="shortcut">
                <dt>{label}</dt>
                <dd>
                  {keys.map((k) => (
                    <kbd key={k}>{k}</kbd>
                  ))}
                </dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </Modal>
  );
}

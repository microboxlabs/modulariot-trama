import type { BoardSummary } from "../board/document";

interface Props {
  boards: BoardSummary[];
  recent: string[];
  changed: Set<string>;
  onOpen: (id: string) => void;
  onCreate: () => void;
}

export function BoardHome({ boards, recent, changed, onOpen, onCreate }: Props) {
  const byId = new Map(boards.map((board) => [board.id, board]));
  const recentBoards = recent.flatMap((id) => byId.get(id) ?? []).slice(0, 4);
  const entry = (board: BoardSummary) => (
    <button className="home-board" key={board.id} onClick={() => onOpen(board.id)}>
      <span className="home-board-name">{board.title}</span>
      <span className="item-meta">{board.nodeCount} {board.nodeCount === 1 ? "nota" : "notas"}</span>
      {changed.has(board.id) && <span className="change-badge">Cambios</span>}
    </button>
  );
  return (
    <section className="board-home" aria-label="Inicio">
      <header><h1>Inicio</h1><button className="signin" onClick={onCreate}>Nueva pizarra</button></header>
      <h2>Recientes</h2>
      {recentBoards.length ? <div className="home-recent">{recentBoards.map(entry)}</div> : <p>Aquí aparecerán las pizarras que abras.</p>}
      <h2>Todas las pizarras</h2>
      <div className="home-list">{boards.map(entry)}</div>
    </section>
  );
}

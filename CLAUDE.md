# Trama

## Where a UI function goes

| Place | Put here | File |
|---|---|---|
| Title bar (`title-actions`) | Actions used in every session: Compartir, Modo vista, Pantalla completa | `src/ui/App.tsx` |
| Board menu (right click on the canvas) | Actions and settings of the open board: add, export, board colours | `src/ui/live/LiveLayer.tsx` |
| Node menu (right click on a node) | Actions on the selected nodes | `src/ui/live/LiveLayer.tsx` |
| Project menu (folder in the sidebar) | Actions and settings of a project: sections, export, project colours | `src/ui/ProjectFolders.tsx` |
| Board row in the sidebar | Rename, archive, favourite | `src/ui/BoardButton.tsx` |
| View dialog | Settings of one view, its colours included | `src/ui/live/ViewDialog.tsx` |
| Account menu | App settings, shortcuts, release notes, updates | `src/ui/Account.tsx` |

Settings never go in the title bar. Add a title-bar button only for an action people use in most sessions.

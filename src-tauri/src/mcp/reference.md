# Trama board reference

Trama is a desktop app with an infinite board (canvas). The person watches the board while you edit it: every change you make appears live in their Trama window, and each `board_patch` call is one step they can undo.

## Workflow

When the person asks a question about their data or their operation, or starts a new subject, call `discovery_guide` first: it gives the rules of the conversation, the plan board and a method per domain.

1. `board_list` to see the project open in Trama and its boards, or `board_create` to start a new one (it opens in the window).
2. `board_open` to show an existing board in the window before you edit it.
3. `board_get` to read the board and its `revision`.
4. `board_patch` in small, coherent steps (for example: one column of notes and its edges). Pass the latest `revision` as `ifMatch`. Each call returns the new `revision` and the ids it created.
5. `board_snapshot` to look at the result: fix overlaps and unreadable notes, and check that each view draws what you meant. A snapshot of a whole board draws views in a compact form: a title and a summary, at most two columns of a table, or grey bars. To read a table or a chart, pass the `region` of one or a few views (their `x`, `y`, `w`, `h`).
6. If `board_patch` fails with `revision_conflict`, the person changed the board: call `board_get` again, re-plan with the current content, and retry. Do not undo their changes.

The person sees your cursor on the board: it moves to each node you read or change, and Trama plays each `board_patch` back as a short sequence. Work in small steps so they can follow. Before a larger change you may call `board_focus` with the nodes (or a region) and a short `note` in their language, for example "Reviso la serie de viajes"; it changes nothing.

`board_share_status` tells whether a board is shared, with its link, general access, number of invitations and published version. Publishing, changing access and unsharing reach other people, so only the person does them, from the Compartir button in Trama; you cannot.

Use `board_delete` only when the person asks to delete a whole board. Pass its ID and the `revision` from `board_get` as `ifMatch`. Deletion is permanent and updates the sidebar. Use `board_patch` to remove individual notes.

## Exports and stories

Exports draw what readers see: notes and views, never query, filter, source, step or table nodes or their edges. Files go to `exportaciones/` in the project folder; a taken name gets " (2)". Tools return the absolute path.

- `board_export`: an image of a board, one node or some nodes (`nodeIds`). `png` at `scale` 1, 2 or 4 (default 2) or `dpi` 150 or 300; `svg` keeps text as text. Colours follow the app's theme. Views show the rows this computer last read; for a board that is not open, `problems` says when some have none.
- `story_get`, then `story_export`: a document of what the analysis found, as `slides`, `page` or `report`. Documents are always light. `report` writes the print-ready HTML; the person prints it to PDF from a browser, or uses Exportar > Informe PDF in Trama.

Write the story yourself from the person's question, the findings, their evidence and their limits:

1. Call `story_get` and start from its JSON.
2. `title`: the main finding as a sentence, not the board's name. `question`: the person's question, one sentence.
3. One idea per section. A `finding` has a `heading` that states it, a short `body`, `evidence` (what supports it) and `limits` (what it does not show).
4. Figures: pick the views that prove each finding by node id from `board_get`; one view per figure, with a `caption` that says what to look at.
5. End with `decisions`, `limits` and `next` when the board has them.
6. Call `story_export`. Fix any `invalid_story` error at the field it names.

Each file is one self-contained HTML file with no network requests. When you have your own tool to publish a page or an artifact, you may offer to publish the file with it. Ask before you publish: the file leaves the person's computer. Trama itself publishes nothing.

## Document

A board is a JSON document:

```json
{
  "id": "b_1a2b3c4d5e6f",
  "title": "Plan de ventas",
  "nodes": { "n_…": { "id": "n_…", "kind": "note", "x": 0, "y": 0, "w": 220, "h": 140, "z": 1, "spec": { "text": "…" } } },
  "edges": { "e_…": { "id": "e_…", "from": "n_…", "to": "n_…" } },
  "frames": {},
  "queries": { "q_…": { "connectionId": "…", "kind": "SQL", "statement": "select ts, valor from lecturas order by ts", "parameters": [], "refresh": { "everySeconds": 30 } } }
}
```

- `nodes` and `edges` are maps keyed by id. Ids are assigned by Trama; inside one patch, use `ref` names to point at nodes you are adding.
- `z` is the paint order (higher is on top). Trama assigns it; new nodes go on top.
- `frames` is reserved; leave it empty.
- `queries` are held by query nodes; see Live nodes.

## Colours

Series, scales and map layers take their colours from a palette: `trama` (default), `mar`, `tierra`, `bosque`, `atardecer`, `viva`. Each has five series colours for the day and the night theme; one-hue and two-colour scales are built from them.

| Level | Where | Absent or null |
|---|---|---|
| View | `palette` in `add_node` / `update_node` of a live node (stored in the node's `spec.palette`) | the board's |
| Board | `{ "op": "set_palette", "palette": "mar" }` (stored in the document's `palette`) | the project's |
| Project | the person sets it in the app | `trama` |

State colours (normal, aviso, critico) and the amber of the selection are the same in every palette. Change a palette only when the person asks for other colours.

## Node kinds

| kind | Fields | Notes |
|---|---|---|
| `note` | `spec: { "text": string, "background"?, "font"?, "size"?, "align"? }` | A card with Markdown text and a style. See Notes. |
| `query` | `queryId`, `spec: { "expanded": boolean }` | Holds one query of the board. Folded 280 × 56, open 480 × 540 by default. See Live nodes. |
| `live` | `view: { kind, spec }` | Shows the rows of the query node an edge connects it to. See Live nodes. |
| `filter` | `spec: { "conditions": [...], "text": string }` | Lets through only the rows that pass its conditions, to the views and filters it feeds. Default 380 × 96. See Filter nodes. |
| `source`, `step`, `table` | `spec: { "name", "title", … }` | Data preparation: files and query results, the steps that transform them, and the tables boards read. See Data preparation. |

## Notes

`text` is Markdown (CommonMark and GFM). Each newline is a line break, so plain text shows as written.

| Syntax | Shows |
| --- | --- |
| `# `, `## `, `### ` | Headings |
| `**bold**`, `*italic*`, `~~strike~~`, `` `code` `` | Inline marks |
| `- item`, `1. item`, `- [ ] task`, `- [x] done` | Lists and task lists; the person ticks tasks on the board |
| `> quote`, fenced code, `---`, GFM tables | Blocks |
| `[text](https://…)` | A link; only `http`, `https` and `mailto` |
| `[text]{.red}` | Text colour: `gray`, `red`, `yellow`, `green`, `blue`, `purple` |
| `[text]{.bg-yellow}` | Highlight in the same colours; combine as `[text]{.red .bg-yellow}` |
| `![alt](asset:…)` | An image the person added to this board; keep these references as they are |

HTML is shown as text. Images from other addresses (`![alt](https://…)`) are never loaded: the note shows a link instead. You cannot add images.

Note style fields, in `add_node` and `update_node`:

| Field | Values (default first) |
| --- | --- |
| `background` | `default`, `gray`, `blue`, `green`, `yellow`, `rose`, `purple` |
| `font` | `sans`, `serif`, `mono` |
| `size` | `normal` (14 px), `small` (12), `large` (17), `xlarge` (21) |
| `align` | `left`, `center`, `right` |

Use colour and backgrounds sparingly: one background per group of notes, colour for a word that needs attention.

## Edges

An edge is a directed arrow `from` → `to` between two nodes. Trama routes it automatically between the closest facing sides; you only choose the two nodes. A node cannot connect to itself, and two nodes can have at most one edge between them (in either direction). Removing a node removes its edges.

## Coordinates and sizing

- World units equal screen pixels at 100 % zoom. `x` grows to the right, `y` grows downward. `x`, `y` are the top-left corner of a node.
- The origin has no meaning; place new content near existing content, or around (0, 0) on an empty board.
- Note size: default 220 × 140, minimum 96 × 64, maximum 4000 × 4000.
- Note text is 14 px with a 20 px line height and 14 px padding (size `normal`). A 220-wide note fits about 26 characters per line. Text that does not fit is cut with an ellipsis, so size each note to its text: `h ≈ 26 + 20 × lines`, plus about 10 px between paragraphs, 30 px per `#` heading and 20 px per table row; `w` 220 to 320 for short notes, up to 480 for paragraphs and tables.

## Layout guidance

- Leave 40 px between notes. A grid of 220-wide notes uses columns 260 apart.
- Lay out flows left to right (columns are stages, rows are items), or top to bottom for hierarchies. Point edges in the direction of the flow.
- Keep related notes close; separate groups by 120 px or more. Use a short title note above a group instead of frames.
- Avoid overlaps and crossing edges. Check with `board_snapshot`.
- Prefer many short notes (one idea each) over one long note.

## Live nodes

A query (`queries` in the board) keeps its own text on one connection of this computer:

| Field | Value |
| --- | --- |
| `connectionId` | From `connection_list`. The text does not depend on it; change it with `update_query` to move a board from one database to another. |
| `kind` | `SQL` or `HTTP_GET`, the connection type's query kind. |
| `statement` | SQL: one read-only statement. |
| `path` | HTTP_GET: path relative to the connection URL. A whole segment `{name}` takes a declared string or number parameter as one URL-encoded segment (no `/`, not `.` or `..`); that parameter is not sent as a query parameter. |
| `rows` | HTTP_GET, optional: dot path to the rows in the answer, such as `data` or `data.items`. With it, an object answer is one row and object fields become `column.field` columns. |
| `parameters` | List of `{name, type, required?, value?}` in binding order: `$1, $2…` (PostgreSQL), `?` (MySQL, MariaDB, SQLite), query parameters (HTTP_GET). BigQuery binds by name: parameter `mandante` is `@mandante` in the statement. |
| `refresh.everySeconds` | 10 to 86400, default 30. On BigQuery Trama runs it at most every 300 seconds, whatever the value. |
| `refresh.timeoutSeconds` | Time limit of one run, 5 to 120, default 20. `timeoutSeconds` in `add_query` and `update_query`. |
| `title`, `paused` | Optional. |

A query never holds a URL with credentials or a secret.

Each query sits in one query node (`kind: "query"`). Live nodes (`kind: "live"`) show its rows: an edge between the query node and a live node, in either direction, feeds that live node. One query node can feed several live nodes; a live node has one source, and a new edge from another query node replaces the old one. Removing a query node removes its query; its live nodes show "sin consulta".

Trama runs a query while its node or one of its live nodes is on screen and the window is open. `live_node_read` and `board_snapshot` run a query of the open board once when it has not run yet. Equal queries (same connection, text and parameters) run once. A connection runs as many board queries at once as its `poolMaxConnections` (default 2; BigQuery 4), and Trama runs at most six in all; the others wait. A query that needs more than 20 seconds needs a higher `timeoutSeconds`; until then it fails with stage `timeout`.

Each view kind takes column roles (column names of the query's rows) and options. Required roles are marked with *. Every kind also takes `label`. Every kind takes `unit` and `decimals` (0 to 6 or null), except:

| Kinds | Take |
| --- | --- |
| `timeseries` | `unit`, not `decimals` |
| `scatter`, `plot`, `box`, `candle`, `arrow`, `hexbin`, `density`, `cells` | neither |

| view.kind | Use it when | Roles | Options | Default size |
|---|---|---|---|---|
| `timeseries` | a value changes over time, one line per series | `time`*, `value`*, `series` | axes and vertical scale (see below) | 420 × 240 |
| `heatmap` | many entities over time; spot which one and when | `key`* (one row of cells per entity), `time`*, `value`* | `bucket` (`auto`, `minute`, `hour`, `day`), `agg` (`avg`, `sum`, `max`), `sort` (`name`, `value`), `rules` | 520 × 300 |
| `indicator` | one number matters: the latest value and its change | `value`*, `time` | `sparkline` (default true), `better` (`higher` default; `lower` shows a rise in red, for days of debt, stock or delay) | 260 × 180 |
| `ranking` | which entities lead now; bars change places between readings | `key`*, `value`*, `time` (latest row per key), `category` (colour) | `limit` (3 to 40, default 10), `order` (`desc`, `asc`), `rules` | 380 × 300 |
| `beeswarm` | which units are out of range right now; one dot per entity along the value axis | `key`*, `value`*, `time` (latest row per key), `state` (text such as "crítico", "aviso", "ok") | `rules`, `min`, `max` (fix the axis) | 520 × 260 |
| `stream` | how a total splits into parts over time | `time`*, `value`*, `series`* | `offset` (`wiggle` flowing, `expand` shares, `zero` stacked) | 520 × 280 |
| `bars` | totals per category or per calendar period (monthly sums); one bar each, split by series | `category`* (axis: a text column, or a date or timestamp column), `value`* (summed), `series` (colour) | `mode` (`stacked`, `grouped`, `expand` shares), `period` (`none` one bar per distinct value, `day`, `week`, `month`, `quarter`, `year` group a date column; a period without rows between two others leaves a gap), `orientation` (`vertical`, `horizontal`), `sort` (`data` as the rows come, `value` biggest first; date axes stay in time order), `percent` (default false), axes and scales (see below) | 520 × 300 |
| `scatter` | how two numbers relate across many entities: clusters, outliers, a trend | `x`*, `y`* (numbers), `key` (name of each point; latest row per key), `series` (colour), `value` (dot size) | `trend` (least-squares line, default false), axes and scales (see below; the titles default to the column names) | 480 × 360 |
| `histogram` | how the values of one number column spread: where most fall, the tails, outliers | `value`* (one row per observation), `series` (colour, stacked) | `bins` (`auto`, `10`, `20`, `40`: about that many ranges), `marker` (`median` default, `mean`, `none`: a reference line), `cumulative` (default false; true adds each range to the ones before it), `percent` (default false), axes, count scale and limits (see below) | 480 × 300 |
| `donut` | what share of a total each category is, in one to three rings; click a group to zoom in (use `bars` to compare many parts or over time) | `category`*, `value`* (summed; rows at or below zero are left out), `parent` (ring inside `category`), `key` (ring outside it) | `shape` (`donut` with the total in the hole, `pie`), `labels` (`around` with a line to each part, `list`, `none`), `figure` (`share`, `value`), `perspective` (`flat`, `tilted`; tilted is for display, its near parts look bigger), `pull` (name of a first-ring part to draw apart) | 420 × 260 |
| `waffle` | one total split into a grid of equal squares, to show how small or large each part is (a few people out of a population, a budget by destination); better than `donut` when a part is under 5 % or the reader should count | `category`*, `value`* (summed; rows at or below zero are left out) | `side` (squares per side, 5 to 50, default 10: the whole is `side` × `side` squares; 50 for parts near 0.1 %), `order` (`value` default biggest first, `data` as the rows come), `colors` (`series` default, `ordinal` when the categories are steps of one scale). Every category gets at least one square; more than five categories fold into "Otros" | 480 × 320 |
| `plot` | a chart no other kind draws: several marks on the same two axes (bars with a target line, a band behind points, a reference rule) | none; the columns go in `marks` | `marks` and `facet` (see Composed plots), `sort` (`data`, `value` biggest first by the first bar mark, `name` by name with numbers in order), `colors` (`series` default; `ordinal` when the series are steps of one scale such as an agreement scale: they take colours from the cool end to the warm one in the order they come, grey in the middle; use it with `order: data` on the bars), axes and scales (see below) | 560 × 340 |
| `box` | how the rows of each category spread: median, middle half, ends and outliers; compare groups by more than their average | `category`*, `value`* (one row per observation), `series` (boxes side by side), `facet` | `orientation` (`vertical` default, `horizontal`), axes and scales (see below) | 480 × 320 |
| `candle` | a price or a balance per period: open, close, high and low, green when it closed higher | `time`* (the period), `open`*, `close`*, `high`*, `low`* (one row per period), `facet` | axes and scales (see below) | 600 × 320 |
| `arrow` | the change of each row between two moments in two measures at once | `x`*, `y`* (before), `x2`*, `y2`* (after), `name` (text at the tip), `series`, `facet` | axes and scales (see below) | 520 × 340 |
| `hexbin` | how many rows fall in each zone of two numbers, when there are too many to read as dots (thousands of rows) | `x`*, `y`* (numbers or times, one row per observation), `facet` | `count` (`auto`, `10`, `20`, `40`: about that many hexagons across), `shape` (`hex` default, `rect` squares), axes and scales (see below) | 520 × 340 |
| `density` | where the rows concentrate in two numbers: outlines of equal density, one set per series; shows the centres and the form of each group | `x`*, `y`*, `series`, `facet` | `points` (default true: each row as a dot under the outlines), axes and scales (see below) | 520 × 340 |
| `cells` | one value per crossing of two categories, as colour: days by month, hour by place, entity by year, a correlation matrix. Unlike `heatmap` it has no time window: every category of the rows is drawn | `x`* (columns), `y`* (rows; up to 400 categories each, dates keep their order), `value`*, `facet` | `reduce` (`sum` default, `mean`, `max`, `min`, `count`: what several rows in a cell become), `palette` (`auto` default: two colours from zero when the values have both signs, one otherwise; `sequential`; `diverging`; `diverging_reversed`, the same with the colours of the two sides swapped, so a fall reads red), `labels` (default false: the value written in each cell), `sort` (`data` as the rows come, `value` rows from the highest total, `name` both axes by name with numbers in order), axes (see below) | 560 × 320 |
| `treemap` | parts of a whole in two or three levels; click a group to zoom in | `category`* (group), `key`* (item), `value`*, `parent` (outer level), `state` | `rules` | 480 × 360 |
| `sankey` | volumes moving between stages (rows are source → target links) | `source`*, `target`*, `value`* | `particles` (default true), `align` (`justify`, `left`) | 560 × 340 |
| `graph` | entities and their relations (rows are links) | `source`*, `target`*, `value` (link weight), `category` (group of the source node) | `labels` (`auto`, `none`) | 520 × 400 |
| `table` | the rows themselves, sorted, with changes flagged | `key` (row id), `value` (column the rules colour) | `columns` (list or null for all, at most 12), `sort` (column), `desc` (default true), `rules`, `formats`, `actions` (see below) | 520 × 320 |
| `matrix` | hundreds to thousands of units at a glance: which are in trouble now; each unit keeps its cell, changed cells pulse | `key`* (one cell per unit), `state` (text such as "crítico", "aviso", "ok"), `value`, `category` (group band), `time` (latest row per key) | `rules` (states from `value`), `states` (see below) | 520 × 340 |
| `map` | units with a position (vehicles, sensors) that move between readings, on a schematic map or Mapbox tiles | `key`* (unit), `lat`*, `lon`* (decimal degrees), `time` (orders several rows of one unit into its path), `state` (text such as "en ruta", "detenido", "sin señal"), `value`, `heading` (degrees from north), `name` (title of a unit's card; default the key) | `trail` (past positions drawn, 0 to 30, default 10), `facets` and `filter` (see Map legends), `outline` (`auto` country outlines when the area spans about 200 km or more, `none`), `rules` (only to give states from `value` when there is no `state` column; omit it otherwise), `basemap` (`esquematico` default, `calles`, `satelite`, `satelite_calles`, `claro`, `oscuro`, `segun_tema` light or dark with the app theme), `traffic` (live traffic over a Mapbox basemap, default false), `states`, `inactive`, `marker`, `formats`, `actions`, `detail` (see below) | 560 × 380 |
| `horizon` | many series over time (10 to 60 sensors) in little height; spot which one rose and when | `time`*, `value`*, `series`* (one row each) | `bands` (2 to 4, default 3; each band is one more fold of the shared scale), `sort` (`name`, `value` = latest value first) | 520 × 340 |
| `timeline` | what happened to each unit over the last hours: state intervals per lane (rows are state changes) | `key`* (one lane per unit), `time`* (start of the state), `end` (end time; without it a state lasts until the unit's next row, the last one until the reading), `state` (text such as "en ruta", "detenido", "crítico"), `value` (with `rules`) | `window` (`auto` all rows, `1h`, `6h`, `24h`), `sort` (`name`, `state` = critical first), `rules` | 560 × 320 |

Axes (`bars`, `histogram`, `scatter`, `timeseries`, `plot`): `xAxis` (`bottom` default, `top`) and `yAxis` (`left` default, `right`) set the side of the plot each axis's ticks and names go on; `xTitle` and `yTitle` (up to 40 characters, default none) name them, with an arrow on an axis of numbers. x is the horizontal axis as drawn: in horizontal `bars` it holds the values and y the categories.

Scales (`plot`, `box`, `candle`, `arrow`, `hexbin`, `density`, `scatter`, `bars`, `timeseries`, `histogram`): `xScale` and `yScale` (`linear` default, `log`) set the scale of an axis of numbers; use `log` when the values span several powers of ten. On a log axis a value of zero or less has no place: points and line vertices with one are left out, and bars and areas start at the power of ten under the smallest value. `xMin`, `xMax`, `yMin`, `yMax` (numbers, default none) fix an end of an axis of numbers in place of the one the data gives, for example `yMin: 0, yMax: 100` for a percentage; marks outside are cut at the plot's edge. Axes of categories and of time ignore both. Which fields each of the older kinds takes: `scatter` all six (a value of zero or less is drawn at the low end of a log axis, and the trend line is not drawn on one); `bars` those of the axis the values are on (`y…` for vertical bars, `x…` for horizontal ones; `expand` ignores them); `timeseries` `yScale`, `yMin`, `yMax` (a value of zero or less is a gap in the line on a log axis); `histogram` `yScale`, `yMin`, `yMax` for the counts, and `xMin`, `xMax`, which set the range that is binned (rows outside are left out of the bins).

`percent` (`bars`, `histogram`): the `value` column holds shares from 0 to 1; the view shows them times 100 with `%` in place of `unit`.

`rules` is a list of up to 6 value ranges that give a state, first match wins: `[{"min": 8, "max": null, "state": "critico"}, {"min": 6, "max": 8, "state": "aviso"}]` (`min` inclusive, `max` exclusive, `state` one of `ok`, `aviso`, `critico`, `inactivo`, optional `label` such as "Estable": the text cards, tooltips and filters show for that range instead of the state's name). Marks in a state take its colour; the rest stay neutral. `inactivo` ("Sin señal") is grey: on a map those units draw dimmer and under flagged ones.

`states` (`map`, `matrix`) lists values of the `state` column and the state each gives, up to 16: `[{"value": "sin señal", "state": "inactivo"}, {"value": "detenido", "state": "aviso"}]`. Values match ignoring case and accents and come before the words the view recognises by itself ("crítico", "warning", "en ruta"…; "sin señal" alone reads as `critico`). There are no custom colours.

`inactive` (`map`) lists up to 4 flags `{ "column", "values", "label"?, "fallback"?, "newest"?, "since"? }`: a unit whose `column` equals one of `values` (ignoring case and accents; `true`/`false` for booleans) is `inactivo`, shown with `label` (default "Sin señal"), before `state` and `rules`. `fallback` lists up to 2 columns read in order when `column` is empty. `newest` names a time column: the flag holds only when it is empty or the same instant as the `time` column. `since` names the time the condition started, for "hace 12 min". Use flags when another column says the unit is off, such as a lost signal or the engine off.

`marker` (`map`) sets how units are drawn:

| Field | Value |
| --- | --- |
| `style` | `auto` (default: dots, arrows along `heading` when few units), `dot`, `arrow`, or `modulariot`: the ModularIoT platform's pin, a drop with a face turned to `heading`, a symptom badge at its tip, and overlapping units folded into a larger drop with the count. |
| `speed` | Column of the speed-limit condition: 1 blue, 2 or 3 amber, 4 red, anything else blue. Only for `modulariot`. |
| `condition` | Column of the symptom condition: 1 to 4 draw the badge (observation, compromised, critical, code black); 0 and 6 (under treatment) none. A folded drop takes the highest `speed` and `condition` of its units and is never grey. |
| `lostSignal` | A flag (as in `inactive`): the pin turns grey with the disconnected face; the unit is `inactivo` with label "Sin señal". |
| `engineOff` | A flag: the pin turns grey with its face; the unit is `inactivo` with label "Motor apagado". `lostSignal` wins. |

With `modulariot`, grey pins carry their label ("Sin señal · hace 12 min", "Motor apagado") when 8 or fewer units are shown, or when selected.

`table` also takes:

| Field | Value |
| --- | --- |
| `formats` | Up to 12 `{ "column", "rules", "display", "tone" }`, one per column. `rules` (same shape as above) tints the cell and puts a state dot in it. `display`: `text` (default), `bar`, a bar in the cell scaled from 0 to the column's largest value, or `code`, for identifiers such as document numbers and plant codes: shown and sorted as written, never as a number. `tone: true` gives each distinct value of a text column its own colour from the palette, as a pill. |
| `actions` | Up to 4 actions shown on the hovered row: `{ "label", "kind": "open_url", "url" }` opens a link, `{ "label", "kind": "copy", "text" }` copies a text. `{column}` in `url` or `text` takes that cell's value (URL-encoded in `url`). `url` must start with `https://` or `http://`. Labels are what the person reads; write them in their language. |

Example: `"formats": [{"column": "temperatura", "rules": [{"min": 8, "max": null, "state": "critico"}], "display": "bar"}, {"column": "zona", "tone": true}], "actions": [{"label": "Abrir ficha", "kind": "open_url", "url": "https://example.com/unidades/{unidad}"}]`. While the board is in edit mode each row's menu also offers "Agregar fila a la conversación" when `key` is set; it attaches the node with that row (see Attached nodes).

A click on a `map` unit selects it, centres the map on it and opens its card: the `name` or key, the state, and the unit's row formatted like the table (the `time` column as "hace 2 min"). Overlapping units fold into a bubble; a click zooms to them or lists them. The map takes `formats` and `actions` as the table does (bars do not apply; actions are buttons on the card, plus "Agregar a la conversación" in edit mode), and:

| Field | Value |
| --- | --- |
| `detail.columns` | Columns the card lists, in order, at most 12; `null` (default) lists every column but `lat`, `lon`, `state` and the title column. |
| `detail.fields` | Up to 24 `{ "column", "label"?, "unit"?, "format"?, "values"?, "item"?, "with"?, "limit"?, "empty"? }`, one per column of the card or of the lookup's row. `format`: `auto` (default, like the table), `text`, `words` (`_` and `-` as spaces), `datetime` (30/11/2026 14:05), `relative` ("hace 12 min"), `duration` (seconds as "2 h 5 min"), `pill`, `list` (a list or JSON list; `item` names the field of each object, such as `symptom_name`). `values`: up to 32 `{ "value", "text", "state"? }`; a matching cell shows `text`, as a pill in the state's colour when `state` is set; `text: ""` hides the line (for a list, each item is mapped). `with`: another column added after " · " (a time as "hace 12 min"). `limit`: a column whose number this one must not exceed; above it the value shows in red with the excess ("72 km/h · 12 km/h por encima del límite"), within it in green. `empty`: `hide` (default) or `show` "—". Empty cells (null, "", [] and {}) are hidden on every card. |
| `detail.lookup` | `{"query": "<query id>", "parameter": "<name>"}` or `null`. On click the card runs that board query once with the parameter bound to the unit's key and shows its first row, formatted by `detail.fields`. The query keeps its stored value; give it its own query node. On a shared board the server runs it only for keys the map shows, with a per-viewer limit. |

Example: `"detail": {"columns": ["velocidad", "limite", "proveedor", "registrado"], "lookup": {"query": "q_fichas", "parameter": "unidad"}}, "states": [{"value": "sin señal", "state": "inactivo"}], "actions": [{"label": "Abrir viaje", "kind": "open_url", "url": "https://example.com/viajes/{viaje}"}]`.

### Composed plots

Use `plot` when the question needs marks the other kinds do not combine. For one kind of mark, prefer its kind (`bars`, `scatter`, `histogram`, `timeseries`): it animates changes and has more options. `marks` is a list of up to 8, drawn in order, the last one on top:

| Mark `type` | Draws | Fields |
| --- | --- | --- |
| `bar` | one bar per category, its rows summed | `x`*, `y`* (the category and the number; `orientation` `vertical` default: categories on x; `horizontal`: categories on y), `series` (colour), `stack` (default true; false sets the series side by side), `order` (`value` default: series from the biggest; `data`: as the rows come, and the first series is the far end of the negatives, for a scale from worst to best across zero), `base` (a number column, default none: the bar goes from that value to the value, for a range or a span of years; no stacking), `width` (0.1 to 1, default 1: share of the band; a thin bar after a wide one draws over it, for a value against its reference), `label` (`none` default; `value` writes the value at the end of the bar, or in the middle of each stacked part; `series` writes the series name in each part, draws every part in one colour and folds none into "Otros") |
| `bins` | how a number column spreads: rows counted per range | `x`* (number), `series`, `count` (`auto`, `10`, `20`, `40`), `stack` (default true; false draws the series over each other, see-through, to compare their spreads), `cumulative` (default false; true adds each range to the ones before it), `highlight` (a number, default none: the range that holds it is drawn in the accent colour) |
| `line` | a line through the rows in x order, one per series | `x`*, `y`*, `series` |
| `area` | a filled band from zero | `x`*, `y`*, `series`, `stack` (default true) |
| `dot` | one point per row | `x`*, `y`*, `series`, `size` (number column) |
| `tick` | a short line per row, across its category | `x`*, `y`*, `series` |
| `text` | the text of a column at a position | `x`*, `y`*, `text`* |
| `box` | how the rows of each category spread: a box from the first to the third quartile with a line at the median, whiskers to the furthest row within 1.5 boxes, and a point per row beyond | `x`*, `y`* (the category and the number, as in `bar`; `orientation`), `series` (boxes side by side) |
| `arrow` | one arrow per row from a point to another: a change between two moments, a movement | `x`*, `y`* (start), `x2`*, `y2`* (end), `series` |
| `candle` | one candle per period of a price or a balance: the body from the open to the close, green when it closed higher and red when lower, with a line from the low to the high | `x`* (the period: a date, a timestamp or a name), `open`*, `close`*, `high`*, `low`* (number columns the query gives per period) |
| `hex` | how many rows fall in each cell of a grid of hexagons over two numbers; a fuller cell is more opaque. Use it in place of `dot` past a few thousand rows | `x`*, `y`*, `count` (`auto` default, `10`, `20`, `40`: about that many hexagons across), `shape` (`hex` default; `rect` counts in squares) |
| `density` | where the rows concentrate: six nested outlines of equal density, one set per series. Put a `dot` mark after it to show the rows too | `x`*, `y`*, `series` |
| `cell` | one rectangle per pair of categories, more opaque the further its value is from the low end (or from zero, in two colours, when the values have both signs); a strip at the top right gives the ends | `x`*, `y`* (categories), `value`*, `reduce` (`sum` default, `mean`, `max`, `min`, `count`), `palette` (`auto`, `sequential`, `diverging`, `diverging_reversed`), `label` (default false; true writes the value of each cell) |
| `rect` | one rectangle per row between two values on each axis: bars of any width (ranges already counted by the query, a width that is another measure), spans, the parts of a whole laid out by the query in two measures | `x`*, `x2`* (the two ends on the horizontal axis: numbers or dates), `y`* (the top), `y2` (the bottom; default zero), `series` (colour), `value` (a number: colours the rectangles by it as `cell` does, in place of `series`), `palette` (`auto`, `sequential`, `diverging`, `diverging_reversed`) |
| `rule` | a reference line across the plot at a constant | `x` or `y` (a number, one of them), `label` |

`facet` (a column, default none) draws one panel per value of that column, up to 12 (in order when the values are numbers or dates, else as the rows come), each with the same marks over its own rows and all on the same axes and colours: use it to compare the same chart across zones, products or periods instead of a series with too many colours. Panels do not show the axis titles.

The marks share the two axes. An axis is of categories when a bar has its categories there or a column on it holds text; of time when its columns hold dates or timestamps; of numbers otherwise. Dates under bars become categories named by their period. Marks that put dates and numbers on the same axis are refused in the view. Aggregate, filter and window in the query; the plot only sums the rows of a bar and counts the rows of a range. A mark without `series` takes one colour and, with several marks, the legend names it by its value column. Dates a quarter apart are named by quarter. A period without rows between two others leaves a gap. Category names that do not fit side by side under the plot are written slanted; dates are thinned instead.

```json
{ "kind": "plot", "spec": { "label": "Ventas y meta", "marks": [
  { "type": "bar", "x": "mes", "y": "ventas" },
  { "type": "line", "x": "mes", "y": "meta" },
  { "type": "rule", "y": 100, "label": "Récord" } ] } }
```

### Map layers

A `map` takes several inputs. Its first input without a layer config is the map's own rows (the units, with the roles above); every other input (a query node, or a filter for a narrowed layer) is a data layer, drawn under the units: `positions → filter ─┐` and `places ──┴→ map`. A filter on one branch narrows only that layer. Other views keep one input. Connect the map's own rows first, then add an edge from each layer's node and give the layer a config in `layers`, keyed by that node's id (`source`); an input without a config draws with settings inferred from its columns. Removing the edge removes its config. Each layer has its own state; a layer that fails says why in the map's layers button, and the map's dot shows the worst state.

`layers`: up to 12 `{ "source", "name"?, "kind"?, "visible"?, "color"?, "columns"?, "minZoom"?, "detail"?, "filter"? }`, drawn in that order (`filter`: see Map legends):

| Field | Value |
| --- | --- |
| `source` | Id of the node the layer's edge comes from. One config per source. |
| `name` | Shown in the layers button, the search results and the card. Default: the query's title. |
| `kind` | `shapes` (polygons and lines from a geometry column), `points` (`lat`/`lon` columns) or `auto` (default: `shapes` when a column holds geometries). |
| `visible` | Default `true`. Viewers can hide a layer for their session. |
| `color` | Hex such as `#1C64F2`, for items without their own; default the platform blue for the first layer, then the categorical palette. |
| `columns` | `{ "geometry", "properties", "lat", "lon", "key", "label", "color", "kind", "parent" }`, each a column or `null` to infer it. `geometry`: GeoJSON Feature or geometry (object or JSON text), or hex WKB/EWKB; Polygon (holes kept), MultiPolygon, LineString, MultiLineString, Point. `properties`: JSON with `shape: "circle"`, `center` and `radius_m` (a circle), or `radius_m` on a Point. `key`: the item's id; `label`: its name; `color`: a hex per row; `kind`: `inner_geofence` marks inner geofences, shown once their `parent` (the parent's `key`) is large on screen. |
| `minZoom` | Web Mercator zoom from which shapes draw (default 10 for `shapes`, 0 for `points`); below it only the names show. |
| `detail` | `{ "columns", "fields" }` of the item's card, as the map's `detail`. |

Names show as pills; names that would overlap group into one pill ("12 geocercas · 3 trayectos") whose click zooms in until it splits. A click on a name or a shape selects it, frames it and opens its card; search finds layer items by name.

Example: `"layers": [{"source": "n_places", "name": "Geocercas", "kind": "shapes", "columns": {"geometry": "geojson.geometry", "properties": "geojson.properties", "key": "id", "label": "name", "color": "color", "kind": "kind", "parent": "parentId"}}]`.

### Map legends

A map shows its legend as round buttons at its left edge, one per row; each opens its options. The person picks options to filter the map: options of one row add up, rows narrow each other, a row with nothing picked lets every row through. Units left out are removed and clusters count the rest. You do not configure the rows; they come from the spec and the columns the rows have:

| Row | When | Options |
| --- | --- | --- |
| Condiciones | `marker.style` `modulariot` with `marker.condition` | Código negro `4`, Condición crítica `3`, En observación `1`, Condición comprometida `2`, Tratamiento `6`, Estable `0` |
| Marcadores | `modulariot` with `marker.speed` | Velocidad normal `0`, `1` or empty; Velocidad grave `2`, `3`; Velocidad gravísima `4` |
| Estado | another `style` with `state`, `rules` or `inactive` | the four states, in the map's words |
| One per facet | an entry of `facets` | its `options` |
| The layer's name | a `shapes` layer whose `kind` column has 2 to 8 values | each value, in the words of the layer's `detail.fields` for that column |

`facets` (`map`): up to 6 `{ "column", "label", "glyph"?, "options"? }` for columns the map does not draw but the person filters by, such as `in_trip`. `glyph`: `dot` (default) or `trip`. `options`: up to 12 `{ "label", "values", "color"? }`; an option lets through the rows whose cell is one of `values` (`""` is an empty cell; booleans read `"true"`/`"false"`). Without `options`, a boolean column offers Sí and No, and another column its values when it has at most 8.

A legend writes filter conditions. When a filter node feeds the map's own rows (or the layer), the legend writes an `in` condition (a `state` condition for Estado) into the filter nearest the map, with `label` the row's name, `names` mapping each value to its option's words and `from` the map's node id; its chip shows on the filter, so a table under the same filter is filtered too, and editing the chip changes the legend. Without a filter node, the conditions go in the map's `filter` (its own rows) or the layer's `filter`, as a list of conditions. To set a legend, patch those conditions; there is no other API. In view mode and on a shared board a choice lasts for the session.

Example: `"facets": [{"column": "in_trip", "label": "Estados de viaje", "glyph": "trip", "options": [{"label": "Con viaje", "values": ["true"], "color": "#2563EB"}, {"label": "Sin viaje", "values": ["false"], "color": "#DC2626"}]}]`, and on the filter node `{"op": "in", "column": "speed_limit_condition", "values": ["2", "3"], "label": "Marcadores", "names": {"2": "Velocidad grave", "3": "Velocidad grave"}, "from": "<map node id>"}`.

Large readings are capped and the node says so: `ranking` shows `limit` entities, `beeswarm` 2,000 dots (every flagged one kept), `heatmap` 60 rows × 120 columns, `stream` 5 series plus "Otros" and 240 time points, `bars` 60 bars (the latest on a date axis) and 5 series plus "Otros", `scatter` 2,000 points and 5 series plus "Otros", `donut` 5 first-ring parts plus "Otros", 240 outer parts and 8 labels a side, `treemap` 600 items, `sankey` 150 links, `graph` 400 nodes and 1,500 links, `table` the rows that fit, sorted, `matrix` 4,000 cells in 12 groups (smaller groups fold into "Otros"), `map` 3,000 units (flagged ones kept; rows without a valid position are counted), `horizon` 60 series × 600 points, `timeline` 150 lanes and the latest 5,000 intervals.

Column roles name columns of the query's rows; numbers that arrive as text ("12.50") and ISO dates are read as such. Unknown spec fields are refused. `update_node` with a `view` merges its `spec` into the current one: fields you leave out keep their value, so send `"rules": []` or `null` to clear one. Changing `view.kind` with `update_node` keeps the fields both kinds have.

Steps:

1. `connection_list`, then `query_run` with the statement or path to see the columns.
2. One `board_patch`: `add_query` (with a `ref`), `add_node` with `kind: "query"` and that `queryId`, `add_node` with `kind: "live"` and a `view`, and `add_edge` from the query node to the live node.
3. `live_node_read` on the query node or a live node: the query, a one-line `summary` of what the view shows (top items, totals, states), `status`, `readingAt`, the `error` when it fails, and the latest rows (`limit`, default 50, max 500; `truncated` is true when rows were left out).
4. `board_snapshot` with the view's rectangle as `region` to see what it draws: order, colours, labels.

States: `cargando` (the first run has not ended; on the open board `live_node_read` and `board_snapshot` start it and wait up to 15 s, so call again when it is still `cargando`), `vivo`, `atrasado` (the last reading is old or came from the cache), `sin_conexion` (the host did not answer), `error` (the run failed; `error.stage` and `error.message` say why), `falta_credencial` (call `connection_open` on the connection so the person fixes it), `falta_conexion` (the connection id does not exist on this computer; the person picks one on the query node, or you call `update_query` with a `connectionId` from `connection_list`), `sin_definir` (the query has no text), `al_preparar` (the connection is read only by data preparation, such as SAP: the query never runs on the board; its rows reach the board through the tables the preparation publishes).

`add_query` and `update_query` refuse a second statement, a kind that does not match the connection, a path outside the connection, undeclared or mistyped values and a required parameter without a value. `paging` (`modulariot` only) reads every page of a paged answer in one run; see the ModularIoT reference.

## Filter nodes

A filter node sits between a query node and views: query node → filter → views. An edge from a query node or a filter to a filter (in that direction, or either direction from a query node) feeds the filter; a view fed by a filter shows only the rows it lets through. Filters chain. Like a view other than a map, a filter has one input, and a new edge replaces the old one. Views fed by the same filter show the same rows, so a map and a table under one filter are filtered together. The filter works on the rows Trama already read: it never changes the query or what runs on the connection.

`spec.text` searches every text column (contains, ignoring case and accents). `spec.conditions` (up to 12, all must hold; a condition with nothing to compare lets every row through):

| `op` | Fields | Passes when |
| --- | --- | --- |
| `contains` | `column`, `value` | the cell contains `value`, ignoring case and accents |
| `equals` | `column`, `value` | the cell equals `value`, ignoring case and accents |
| `in` | `column`, `values` (up to 50), `names`?, `from`? | the cell equals one of `values`; `""` matches an empty cell. `names` maps a value to the chip's words; `from` is the map whose legend wrote it (see Map legends) |
| `range` | `column`, `min`, `max` (numbers or `null`) | the cell is a number from `min` to `max`, both inclusive |
| `is` | `column`, `value` (`true`, `false` or `null`) | the cell reads as that boolean (`true`, `"false"`, `"sí"`, `1`…) |
| `state` | `states` (`ok`, `aviso`, `critico`, `inactivo`) | the row's state is one of them, by the `rules`, `state`/`states` and `inactive` of the first view below the filter that has them |

Each condition takes an optional `label` (up to 40 characters) that its chip shows instead of the column name, such as `"Patente"`. Empty cells never match `contains`, `equals` or `range`, nor `in` unless `values` has `""`.

Example: `{"op": "add_node", "ref": "f", "kind": "filter", "x": 360, "y": 0, "filter": {"conditions": [{"op": "contains", "column": "asset_id", "value": "", "label": "Patente"}, {"op": "state", "states": ["critico"]}]}}`, then `add_edge` from the query node to `f` and from `f` to each view. `update_node` with `filter` replaces `conditions` and `text` when given and keeps the other. `live_node_read` on a filter returns the rows it lets through.

People can change a filter's conditions on the board; in view mode and on a shared board the change lasts for their session only and is not saved.

## Data preparation

Sources, steps and tables prepare data on the person's computer. A source holds the rows of a file, of a query, or example rows. A step transforms the rows of its inputs with one SQL statement or a Python program. A table publishes the rows of its input for every board of the project, which reads it through the connection `proyecto`. Trama runs them with a data engine (DuckDB) inside the app. View mode, exports, stories and shared boards leave these nodes out. `discovery_guide` with method `data-preparation` says how to plan the work.

| kind | Folded size | Open |
| --- | --- | --- |
| `source` | 300 × 104 | A sheet, default 860 × 520, with tabs Resultado, Comprobaciones and Cómo |
| `step` | 320 × 132 | Also Entran (main input) and Fuera (rows left out) |
| `table` | 300 × 150 | Like a source |

### Specs

Every spec has `name`: `^[a-z][a-z0-9_]{0,62}$`. Sources, steps and tables of a board share one name space: a second node with a name already used fails with `duplicate_name`. Name a source after its system and the file's content (`viajes_tms`), and keep the person's word for the table (`viajes`). A step reads each input as a view of this name, and a table is published under it. Renaming a node breaks the steps and board queries that use the old name. `title` (at most 200 characters) is the name on the card. Unknown spec fields are refused.

| Source field | Value |
| --- | --- |
| `origin` | `{"type": "file", "sheet"?, "headerRow"?, "delimiter"?, "encoding"?}` or `{"type": "query"}` (fed by a query on a SQL connection). `headerRow` is the row of the column names counted from 1 (1 to 1000); `delimiter` 1 to 4 characters; `encoding` `utf-8`, `utf-16` or `latin-1`. Without them Trama detects the encoding and delimiter and reads names from the first row (Excel: the first used row). |
| `expects` | `{"columns": [{"name", "type"}], "note"?}`: up to 500 columns the source should have. Types: `text`, `number`, `integer`, `date`, `datetime`, `boolean`. |
| `example` | `{"rows": [[…]]}`: up to 50 rows, one value per `expects` column, in that order. Dates `YYYY-MM-DD`, datetimes `YYYY-MM-DD HH:MM[:SS]`, `null` for empty. A file source uses them until a file is loaded. |

| Step field | Value |
| --- | --- |
| `technique` | `clean`, `join`, `stack`, `group`, `compute`, `filter`, `reshape`, `map` or `program`. It sets the card's icon and label. |
| `says` | One sentence of what the step does, at most 200 characters. |
| `language`, `code` | `sql`: one SELECT (DuckDB SQL, at most 100,000 characters; `with` allowed). `python`: a program; see Python steps below. |
| `main` | The input whose rows are counted in and left out. Default: the only input. Required with `key` when the step has several inputs. |
| `key` | Columns that identify a row of `main` in the result, with the same names in both. With it the step counts and lists the rows of `main` that are not in the result, and `duplicates` (result rows minus distinct keys). |
| `checks` | Up to 50; see below. |

| Table field | Value |
| --- | --- |
| `description` | What one row is, at most 2,000 characters. Required. |
| `columns` | `{"<column>": "<description>"}`, at most 1,000 characters each. |
| `checks` | Up to 50; see below. |

Checks run on the result; a failed check does not stop the run. `{"type": "unique", "columns": [...]}` fails on rows whose columns repeat. `{"type": "complete", "columns": [...]}` fails on rows with an empty one. `{"type": "condition", "sql": "toneladas between 0 and 40", "says": "…"}` fails on rows where the expression is false or empty; in a step it may read the step's inputs by name.

### Edges

| From | To | Rule |
| --- | --- | --- |
| query node | `source` with origin `query` | Feeds the source with the query's rows. One query per source. The query's connection is PostgreSQL, MySQL, MariaDB, BigQuery or SQLite. |
| `source` or `step` | `step` | One input of the step; a step takes several. |
| `source` or `step` | `table` | The table's one input. |

A source takes no input from a source, step or table. A table feeds no source, step or table. Prep edges form no cycle.

### Patch operations

Add a source with example rows:

```json
{ "op": "add_node", "ref": "src", "kind": "source", "x": 0, "y": 0, "spec": { "name": "viajes_tms", "title": "Viajes del TMS", "origin": { "type": "file", "headerRow": 3 }, "expects": { "columns": [{ "name": "viaje_id", "type": "text" }, { "name": "llegada", "type": "text" }, { "name": "toneladas", "type": "number" }] }, "example": { "rows": [["V001", "13-01-2026 08:30", 24.3], ["V002", "13-01-2026 14:10", 22.1]] } } }
```

In `add_node`, `queryId` may be the `ref` of an `add_query` earlier in the same patch.

Add a step, a table and their edges:

```json
{ "op": "add_node", "ref": "clean", "kind": "step", "x": 420, "y": 0, "spec": { "name": "viajes_limpios", "title": "Fechas y toneladas", "technique": "clean", "says": "Da formato de fecha a la llegada.", "language": "sql", "code": "select viaje_id, try_strptime(llegada, '%d-%m-%Y %H:%M') as llegada, toneladas from viajes_tms", "key": ["viaje_id"], "checks": [{ "type": "complete", "columns": ["llegada"] }] } }
{ "op": "add_node", "ref": "tab", "kind": "table", "x": 840, "y": 0, "spec": { "name": "viajes", "title": "Viajes", "description": "Una fila por viaje.", "columns": { "toneladas": "Toneladas declaradas en el TMS." }, "checks": [{ "type": "unique", "columns": ["viaje_id"] }] } }
{ "op": "add_edge", "from": "src", "to": "clean" }
{ "op": "add_edge", "from": "clean", "to": "tab" }
```

A query source: `add_query` and a query node as in Live nodes, a source with `"origin": {"type": "query"}`, and `add_edge` from the query node to the source. The query reads up to 5,000,000 rows; past that it stops, and the source is `sample`. It runs on the source's first run and again only with `reload` in `prep_run`. Columns keep their types. A timestamp with time zone arrives in UTC without zone; a timestamp without zone arrives as stored. JSON and arrays arrive as text.

A Python step, with its program as `code`:

```python
# /// script
# requires-python = ">=3.12"
# dependencies = ["pyarrow==26.0.1"]
# ///
import pyarrow.compute as pc
import pyarrow.parquet as pq

viajes = pq.read_table("entrada/viajes.parquet")
toneladas = pc.divide(viajes["kilos"], 1000.0)
pq.write_table(viajes.append_column("toneladas", toneladas), "salida.parquet")
```

| Program rule | Value |
| --- | --- |
| Header | `# /// script` … `# ///` before any code; `dependencies` each pinned with `==` |
| Packages | Wheels only; nothing is built from source |
| Inputs | `entrada/<input name>.parquet`, one per input |
| Result | `salida.parquet` in the working folder |
| While it runs | No network, empty environment, no files outside its folder |
| Limits | 30 minutes, 5,000,000 result rows |

Change a spec: `{ "op": "update_node", "id": "n_…", "spec": { "main": "viajes_tms", "key": ["viaje_id"] } }`. Each field given replaces the current one; `null` removes an optional one: `"spec": { "key": null }`. The result must still be a valid spec.

Open as a sheet: `"expanded": true` in `add_node` or `update_node`, with optional `w` and `h`; `"expanded": false` folds it. A folded node takes no `w` or `h`.

### Runs

`prep_run` executes the nodes that are stale: never run, failed, or changed in a way that changes the result (code, `main`, `key`, checks, inputs, a new load, any field of a table). A change of a step's `title` or `says` keeps it done. A node whose input has no data stays `stale`. A Python step waits as `needs_review` until the person approves its program in Trama; the nodes after it stay `stale`. A changed program waits for approval again. You cannot approve a program. A board runs one run at a time.

| Status | Meaning |
| --- | --- |
| `waiting_file` | A file source with no file and no example rows. |
| `stale`, `queued`, `running`, `done`, `error` | As named; `error` carries `{code, message}`. |
| `needs_review` | A Python step waiting for the person's approval. |

Quality of a node: `example` when a source behind it holds example rows, else `sample` when the run used part of the rows, else `complete`. When the sources of a run hold more than 200,000 rows, the run first executes with the first 20,000 rows of each source and publishes the tables as `sample`, then runs on all rows. `sample: false` in `prep_run` skips that pass; `true` forces it.

### Tools

| Tool | Arguments | Answer |
| --- | --- | --- |
| `prep_file_profile` | `path` (relative to the project folder), `options` (`sheet`, `headerRow`, `delimiter`, `encoding`) | `format`, `sheets`, `headerRow`, `encoding`, `delimiter`, `rows`, `columns` [`name`, `type`, `complete` 0 to 1, `samples`: the first 5 distinct non-empty values in file order], `preview` (5 rows). A workbook answers for one sheet: the first, or `options.sheet`. Loads nothing. |
| `prep_load_file` | `boardId`, `nodeId` (a file source), `path` | The `prep_status` answer. Descendants become stale; call `prep_run`. |
| `prep_run` | `boardId`, `nodes`, `reload` (sources to load again), `sample` | `{boardId, runId}` at once. |
| `prep_status` | `boardId` | `engine` (`ready`, `missing`); `nodes` [`id`, `name`, `title`, `kind`, `status`, `quality`, `rowsIn`, `rowsOut`, `leftOut`, `duplicates`, `failedChecks` [`index`, `failing`], `error`]; `run`; `problems` [`node`, `code`, `message`] when the board breaks a rule. |
| `prep_rows` | `boardId`, `nodeId`, `tab` (`result`, `in`, `out`, `check:<i>` from 0), `offset`, `limit` (default 50, max 200) | `columns` [`name`, `type`], `rows` (objects), `offset`, `total`. |
| `prep_profile` | `boardId`, `nodeId` | `columns` [`name`, `type`, `rows`, `complete`, `distinct` (exact count of non-empty values), `min`, `max`, `top` (10 values with counts), `bins` (7, numbers and dates)]. |
| `prep_tables` | none | `tables` [`name`, `title`, `description`, `board`, `node`, `columns` (`type`, `description`, `complete`, `distinct`), `rows`, `quality`, `publishedAt`, `checks` with `ok` and `failing`]. |

Rows come as in `live_node_read`: dates `YYYY-MM-DD`, datetimes ISO-8601, decimals and 128-bit integers as text.

In `prep_status`:

| Field | Value |
| --- | --- |
| `leftOut`, `duplicates` | On a step with `key`: numbers, 0 when none. Absent on other nodes. |
| `run` | The running run, or the board's last run since Trama started, which stays until the next run starts. `null` before the first run. |
| `run.status` | `running`, `done`, `error` (a node failed) or `cancelled`. |
| `run.pass` | `sample` or `complete`. |
| `run.current` | The node running now. |
| `run.seconds` | Duration of a finished run. |

To wait for a run, call `prep_status` every few seconds until `run.id` is the `runId` that `prep_run` returned and `run.status` is not `running`.

### Errors

`board_patch` refuses a prep operation with `missing_field` (no `spec`), `bad_name`, `duplicate_name`, `invalid_spec`, `unknown_field` (`w`/`h` on a folded node, `text`, `view`), and on `add_edge` with `source_has_input`, `table_one_input`, `table_has_output` or `cycle`. `prep_run` refuses a board that breaks a rule with that rule's code; `prep_status` lists all of them in `problems`. Node errors appear in `prep_status`.

| code | Meaning | What to do |
| --- | --- | --- |
| `step_needs_input`, `table_one_input`, `source_needs_query`, `source_has_input` | An edge is missing or wrong. | Add or remove the edge. |
| `unknown_main` | `main` is not an input, or a step with several inputs has `key` without `main`. | Set `main` to an input's name. |
| `table_name_taken` | Another board of the project publishes that table name. | Rename the table, or edit the other board's table. |
| `bad_spec` | Example rows without `expects`, a row with the wrong number of values, or an empty key or check. | Fix the field the message names. |
| `unknown_input` | The SQL reads a name that is not an input of the step, or a program reads `entrada/<name>.parquet` for a name that is not an input. | Add the edge, or use an input's name. |
| `unknown_column` | The SQL, `key` or a check names a column that does not exist; the message may list candidates. | Use the column the input has; `prep_profile` lists them. |
| `type_mismatch` | Values of two types meet, or an example value does not match its column type. | Cast or convert in a `clean` step. |
| `syntax`, `not_one_select` | The code does not parse, or holds two statements. | Write one SELECT. |
| `not_allowed` | The code reads a file outside the project data, or a tool `path` leaves the project folder. | Read only the inputs; pass paths inside the project folder. |
| `engine` | Another engine error; the message is the engine's. | Fix the statement. |
| `wrong_format`, `unsupported_format`, `empty_file`, `unknown_sheet`, `bad_header_row`, `bad_option` | The file cannot be read with its extension or options. | Profile it, fix `origin`, and load the file again. |
| `not_a_source`, `not_a_file_source`, `not_found` | The node is not a (file) source, or has no result yet. | Check the node id, or run first. |
| `engine_missing` | The data engine is not installed. | Ask the person to press Descargar on a file source card, then run again. |
| `busy` | The board is running. | Wait for the run, then retry. |
| `timeout`, `cancelled` | A statement, query or program ran 30 minutes, or the run was cancelled. | Narrow the work, or ask the person. |
| `no_prep` | The board has no sources, steps or tables. | Use the board that holds them. |
| `unsupported` | Data preparation needs the desktop app. | Tell the person. |
| `http_source` | A ModularIoT or other HTTP query feeds a source. | Use a SQL, SAP, Salesforce or Odoo connection, or ask the person for an export file. |
| `project_source` | A query on `proyecto` feeds a source. | Build on the source or step behind that table, on the board that publishes it. |
| `query` | The database refused the statement, or a column type cannot be exported. | Fix the statement; cast binary columns. |
| `connection` | The database cannot be reached, or its settings are wrong. | `connection_test`, then tell the person. |
| `credential` | The connection's credential is missing or refused. | Ask the person to fix the credential in Trama. |
| `inactive` | The connection is turned off. | Ask the person to turn it on. |
| `python_missing` | Python is not installed. | Ask the person to install Python in Trama, then run again. |
| `no_header` | The program does not start with a valid `# /// script` header. | Add the header before any code. |
| `unpinned_dependency` | A dependency is not pinned with `==`; the message names it. | Pin it to one version. |
| `no_wheel` | A pinned package has no wheel for this computer; the message names it. | Pin a version that publishes wheels, or use another package. |
| `python_env` | The dependencies cannot be installed; the message is the installer's. | Fix the version or the package name the message names. |
| `python_error` | The program stopped with an error; the message is the end of its traceback. | Fix the program. |
| `no_output` | The program ended without writing `salida.parquet`. | Write the result to `salida.parquet`. |
| `too_many_rows` | The program wrote more than 5,000,000 rows. | Group or filter inside the program. |

### Project connection

The connection `proyecto` is built in and listed first. It reads the published tables of the open project, with no credential.

- `connection_schema` lists the tables in schema `main` with their columns, types and descriptions; `prep_tables` adds rows and quality.
- Deleting a board keeps the tables it published. Another board can publish a table with the same name, and that replaces the data.
- Queries are DuckDB SQL, one SELECT, table names as published: `select semana, count(*) as viajes from viajes group by all`. The `data-preparation` method lists the dialect differences that matter.
- Query parameters are refused (`not_supported`); write values into the statement.
- The usual limits of a run apply (20 seconds by default, 5,000 rows, 2 MiB, 100 columns): aggregate in SQL.
- Engine errors come as `upstream_failed` with `engineCode`, for example `unknown_table`, `unknown_column`, `type_mismatch`, `syntax`; a missing engine as `not_supported` with `engineCode` `engine_missing`.
- A reading has `quality` `example` or `sample` when a table it names is not complete (`query_run`, `live_node_read`); without `quality` it is complete. Say so with any figure, and state no figure in the chat from such a reading.
- After a run, Trama reads again the queries on `proyecto` of the board that ran, when it is open. Other boards read the new rows at their next refresh (`everySeconds`).
- On a shared board, these queries show the rows this computer last read; they change only while Trama is open here.

### What the person sees

| Element | Shows |
| --- | --- |
| Card | Fuente, Paso or Tabla, its title, a chip "Ejemplo" or "Muestra" when the data is not complete, and its state: "Falta este archivo. Arrástralo aquí.", "Leyendo…", "Espera tu revisión", the error message, or rows and columns. |
| Band | Each edge between prep nodes is a band whose width grows with the rows it carries (3 to 28, by the square root of rows over the board's largest count). The count shows from zoom 0.6. Example and sample rows are hatched; a band before its rows are counted is a thin dashed line. |
| Stub | Under a step with `key` and rows left out, a short hatched stub with "N fuera"; a click opens the step on its Fuera tab. |
| Engine | When the engine is missing, a source card offers "Descargar" (one download). |

Refer to them by these words, for example "la banda rayada son datos de ejemplo".

### Limits

| Limit | Value |
| --- | --- |
| Example rows | 50 per source |
| Query source | 5,000,000 rows, 30 minutes; a cut source is `sample` |
| Python step | 30 minutes, 5,000,000 rows |
| Engine statement | 30 minutes |
| `prep_rows` | 200 rows per call |
| Step results | Not readable on `proyecto`. To count or aggregate a step's rows, publish a table from it. |
| Loads kept | The two most recent per source |

## Recipes

A recipe is a ready-made data preparation for a question across business systems, with its analysis boards and controls. The catalog comes with Trama. `discovery_guide` with method `recipes` says when to propose one.

| Tool | Arguments | Answer |
| --- | --- | --- |
| `recipe_list` | none | `recipes` [`id`, `version`, `title`, `summary`, `questions`, `systems` [`role`, `type`, `label`, `requires`, `notes`], `parameters` [`name`, `type`, `title`, `default`, `help`], `tables` [`name`, `title`, `description`], `boards` (titles), `controls` [`id`, `title`, `says`, `severity`], `readme`]; `installed`, the entries of `recetas.json` [`recipeId`, `version`, `bindings` (role to connection id), `parameters`, `prepBoardId`, `boardIds`, `controlsBoardId`, `installedAt`]. |
| `recipe_install` | `recipeId`; `connections` {role: connection id} for each role whose type is not `FILE`; `parameters` {name: value} to change | `installed`, as in `recipe_list`, and `runId` of the preparation; or `runId` null and `prepError` when the run did not start. |

`recipe_install`:

1. Checks the parameters (a missing one takes its default) and that each role's connection is on this computer and has the role's type.
2. Creates the board "Preparación · <title>": per source a folded query node on the bound connection (refresh every hour) feeding a source with origin `query`, then the steps and tables with their edges, left to right. A `FILE` source has no query; it waits for its file.
3. Creates the analysis boards and the board "Controles · <title>": per control a note and a table view of its rows, read from `proyecto`.
4. Writes `recetas.json` in the project folder and starts `prep_run` on the preparation board. Follow it with `prep_status` on `prepBoardId`.

`{{name}}` in a statement, step code or board text is the parameter's value: text quoted for the query kind, numbers as written, dates `YYYY-MM-DD`, booleans `true` or `false`. A control is one SELECT over the recipe's tables. Each row is an open finding, and its `key` columns identify it from one run to the next. On the controls board, its table shows the `key` columns as codes. With `labels`, `{column: header}`, the table shows only those columns, in that order, under their headers; the SQL, `key` and `message` keep the column names. For a `FILE` role, load the person's file with `prep_load_file` and call `prep_run`.

| Error | When |
| --- | --- |
| `recipe_not_found` | No recipe has that id. Call `recipe_list`. |
| `already_installed` | The project has the recipe and one of its boards exists; `installed` names them. |
| `invalid_arguments` | An unknown role or parameter, or a value of the wrong type. |
| `missing_connection` | A role has no connection, the id is not on this computer, or its type is not the role's; `role`, `type` and `label` say which. |
| `table_name_taken` | Another board of the project publishes a table of the recipe; `tables` names them. |
| `invalid_recipe` | A board of the recipe breaks a `board_patch` rule; nothing was created. |

## Attached nodes

The person can attach board nodes to a message. The message then starts with one block:

```
<trama-nodes board="b_1a2b3c4d5e6f">
<node id="n_…" kind="live" view="table" query="q_…" title="Unidades refrigeradas" row-column="unidad" row-key="U-104"/>
<node id="n_…" kind="note" title="Revisar la carga de la sala 3"/>
</trama-nodes>
```

| Attribute | Value |
| --- | --- |
| `board` | The board the nodes belong to. |
| `id` | The node id. |
| `kind` | `note`, `query` or `live`. |
| `view` | Live nodes: the view kind. |
| `query` | Query nodes: the query they hold. Live nodes: the query that feeds them; absent when none does. |
| `title` | The note's first line without Markdown, the query title or the view label, as the person sees it. |
| `row-column`, `row-key` | Present when the person attached one row of a table: the key column and that row's value. |

The block holds no rows. Read the nodes with `board_get` and the data with `live_node_read` on the node id; for a row, find it by `row-column` = `row-key` in the rows. The person's words follow the block; they usually ask about these nodes.

## Connections

Trama keeps the person's data connections and credentials on this computer (`origin: local`). `connection_types` lists the types, their fields and the credential kinds each accepts.

| Type | Where | Operations |
|---|---|---|
| `POSTGREST` | `target`: https base URL of a PostgREST API | `HTTP_GET` |
| `POSTGRESQL`, `MYSQL`, `MARIADB` | `settings`: `host`, `port`, `database`, `tls` (the engine's sslmode, default full verification), `caCert`, pool fields | `SQL` |
| `SQLITE` | a file the person picks | `SQL` |
| `BIGQUERY` | `target`: `project.dataset`, or `dataset` when the service account names the project; `settings`: `maxBytesBilledGb` | `SQL`; see BigQuery |
| `SAP_ODATA` | `target`: https URL of the OData root, such as `https://host/sap/opu/odata/sap/`; `settings`: `sapClient`, `services` (comma-separated, such as `API_SALES_ORDER_SRV`), `pageSize` | `ODATA`, only in data preparation; see SAP |
| `SALESFORCE` | `target`: the org's My Domain URL, such as `https://example.my.salesforce.com`; `settings`: `apiVersion` (default `62.0`) | `SOQL`; see Salesforce |
| `ODOO` | `target`: the Odoo URL, such as `https://example.odoo.com`; `settings`: `database` (required), `api` (`json2`, the default, for Odoo 19 and later; `jsonrpc` for Odoo 14 to 18) | `ODOO`; see Odoo |
| `MAPBOX` | nothing; one per computer, holds the public map token | none: it gives `map` views their `basemap` tiles |

- A credential is its own object (`credential_list`): one may serve several connections. You never see or send its secret.
- `connection_list` shows `status`: `active`, `untested`, `failing` (see `lastError.stage`: `dns`, `tcp`, `tls`, `auth`, `http`, `query`, `config`, `credential`) or `missing_credential`.
- Each database connection has its own pool of connections. `settings` may set `poolMaxConnections` (1 to 16, default 2: also how many board queries run at once on it; the others wait as `queued`), `poolAcquireSeconds` (1 to 120, default 10), `poolIdleSeconds` (10 to 3600, default 60) and `poolLifetimeSeconds` (60 to 86400, default 1800). Keep the defaults unless the person asks. `connection_list` shows `pool`: `inUse`, `idle`, `max`, `waiting`.
- `connection_create` creates one without a secret. Pass `credentialRef` to reuse an existing credential of an accepted kind. Otherwise, if it needs one, call `connection_open` so the person types it in the form it opens.
- `connection_test` checks the connection with its stored credential.
- `connection_open` shows the Connections window in Trama on one connection. `focus: "credential"` (the default when the connection has no credential) opens its credential form with the first field focused and the type's credential kind chosen; `"details"` shows the connection. It returns `opened`, `hasCredential`, `status` and, for the form, `credentialKind`. A connection from the platform or of another origin opens on its details. Unknown ids answer `connection_not_found`. Call it instead of describing where the person should click.
- A `map` view with a `basemap` other than `esquematico` needs a `MAPBOX` connection in `connection_list`. Without one it draws the schematic map and asks the person for the token. The token never reaches you.

## Operations

An operation is a stored read-only request under a connection. Boards do not use operations directly: copy an operation's statement or path and parameters into `add_query`.

- `operation_list` lists the operations of a connection.
- `operation_save` creates or replaces one: `name` and `parameters`, each with `name`, `type` (`string`, `number`, `boolean`), optional `required` and optional `const` (a fixed value no run can change). `HTTP_GET` takes `path` relative to the connection URL (for example `rpc/trips_by_day`). `SQL` takes one `statement`; parameters bind in declaration order as `$1, $2…` (PostgreSQL) or `?` (MySQL, MariaDB, SQLite), or by name as `@name` (BigQuery). Cast in PostgreSQL when needed (`$1::date`).
- `connection_schema` lists the schemas, tables, views and columns with their types of a SQL connection. Call it before you write SQL, and use the names it returns (quote mixed-case names: `"MiotSymptoms"."Treatment"`). Filter with `schema` and `table` (substrings). It answers at most 300 tables and 3,000 columns; `truncated` says some were left out. The catalog is cached for 10 minutes; pass `refresh: true` after the person changed the database.
- `query_run` runs a statement or path that is not stored, with the same rules. Parameters are board parameters with their `value`.
- `operation_run` runs one with parameter values. It returns `columns`, up to `limit` `rows` (default 50), `rowCount` and `truncated`. Pass `boardId` so the person sees which board used it.

SQL runs inside a read-only transaction (SQLite: a read-only file); the database refuses writes, DDL and a second statement. Numbers and booleans come as JSON numbers and booleans, decimals and dates as text, bytes are refused (cast them). Runs stop at 20 seconds (a board query's `timeoutSeconds` or `query_run`'s `timeoutSeconds`, up to 120), 5,000 rows, 2 MiB or 100 columns. Every value must be text, a number, true/false, null or a flat list. BigQuery has no read-only transaction: Trama first asks BigQuery for the statement's type (a dry run, not billed) and runs only one `SELECT`.

### BigQuery

| Rule | Value |
| --- | --- |
| Parameters | By name. Declare `mandante` and write `@mandante`. `string` binds STRING, `boolean` BOOL, `number` INT64 when whole, else FLOAT64. A parameter without a value binds a NULL of its type. |
| Names | The connection's dataset is the default: `orders` reads `sales.orders`. Name other datasets and projects with backticks: `` `acme-project.ops.trips` ``. |
| Statement | GoogleSQL, one `SELECT`. DML, DDL, scripts and several statements are refused with `upstream_failed`, stage `query`, `engineCode` the statement type. |
| Refresh | At most every 300 seconds. Use `everySeconds: 900` for dashboards. |
| Cost | Each run is billed by the bytes it scans, up to the connection's `maxBytesBilledGb` (default 1). Select only the columns you need and filter on partition columns. A run above the cap fails with `limit_exceeded`. |
| Values | INT64 as a number, or text beyond ±2^53; FLOAT64 and BOOL as such; NUMERIC, BIGNUMERIC, DATE, DATETIME, TIME, STRING, JSON and GEOGRAPHY as text; TIMESTAMP as ISO-8601 UTC text. An ARRAY of scalars is a list; a STRUCT becomes `column.field` columns; anything deeper is JSON text. BYTES is refused: cast it, for example `TO_BASE64(col)`. |
| Schema | `connection_schema` lists the connection's dataset first, then the project's other datasets the credential can list, each as a schema with its tables, views and column types. |
| Errors | `detail` holds BigQuery's message with `[line:column]`; `position` points at it. Quota and rate limits answer `busy`. |

### SAP

SAP is read only by the fixed queries of a data preparation or a recipe: a `source` node fed by an `ODATA` query node, run by `prep_run`. `query_run`, `operation_run` and `operation_save` on SAP answer `not_supported` with `engineCode` `sap_preparation_only`; read the tables the preparation publishes instead. `connection_test` and `connection_schema` work.

| Rule | Value |
| --- | --- |
| Statement | `<service>/<entity set>?<options>`, such as `API_SALES_ORDER_SRV/A_SalesOrder?$select=SalesOrder,SoldToParty,TotalNetAmount&$filter=SalesOrganization eq 'CL10'`. No parameters: write values in the statement. |
| Options | `$select`, `$filter`, `$orderby`, `$top`, `$skip`, `$expand`, `$search`, `$apply`, `$count`, `$inlinecount`. Not `$format` or `sap-client`: the connection sets them. Select only the columns you need. |
| Paging | Trama reads every page, `pageSize` rows per request (default 1000), in key order unless the statement has `$orderby`. |
| Types | From the service's `$metadata`: integers, decimals as numbers, booleans, dates, datetimes in UTC, times as `12:30:00`, everything else text. |
| Schema | `connection_schema` lists one schema per service in `services`, with its entity sets and their properties. Without `services` it answers `not_supported`. |
| Errors | `detail` holds SAP's message, `engineCode` its error code. `engineCode` `/IWFND/MED/170` means the service is not active in SAP Gateway: ask the person's IT team to activate it with transaction `/IWFND/MAINT_SERVICE`. |

### Salesforce

| Rule | Value |
| --- | --- |
| Credential | `OAUTH2_CLIENT_CREDENTIALS` of an external client app with the client credentials flow: `tokenUrl` `https://<My Domain>/services/oauth2/token`. Salesforce documents the client ID and secret in the request body: `clientAuth` `body`. Or `BEARER` with an access token. |
| Statement | One SOQL `SELECT`, such as `SELECT Id, Name, Amount, StageName, CloseDate, Account.Name FROM Opportunity WHERE IsClosed = false`. No parameters: write values in the statement. |
| Paging | Trama reads every page Salesforce gives. A board query stops at the run limits; add `LIMIT` or aggregate with `GROUP BY` for boards. |
| Columns | The SELECT list in order. `Account.Owner.Name` is one column with that name; `attributes` is dropped. A subquery is one column of JSON text. `SELECT COUNT() …` gives one row with the column `count`. With `GROUP BY` or aggregate functions, columns are named by alias or `expr0`, `expr1`…: give every aggregate an alias. |
| Types | From each object's `describe`: `int` as integers, `double`, `currency` and `percent` as numbers, booleans, dates, datetimes in UTC, everything else text. |
| Refresh | At most every 60 seconds; each run uses the org's daily API requests. |
| Schema | `connection_schema` lists the queryable objects (common sales objects first, then custom `__c` objects) with their fields, types and labels. A reference field names its relationship, such as `AccountId · Account → Account`: write `Account.Name`. |
| Errors | `detail` holds Salesforce's message, `engineCode` its `errorCode`, `position` the place it points at. `REQUEST_LIMIT_EXCEEDED` answers `busy`. |

### Odoo

| Rule | Value |
| --- | --- |
| Credential | `USERNAME_PASSWORD`: the person's Odoo login and an API key (Preferences → Account Security → New API Key). |
| Statement | JSON: `{"model": "sale.order", "fields": ["name", "partner_id", "amount_total"], "domain": [["state", "=", "sale"]], "order": "date_order desc", "limit": 500}`. `model` and `fields` are required; `domain`, `order`, `limit` and `context` are optional. No parameters: write values in the domain. |
| Columns | `id`, then `fields` in order. A many2one field gives two columns: `partner_id` (the id) and `partner_id.name` (the display name). Do not list `partner_id.name` in `fields`. |
| Types | From `fields_get`: `integer` as integers, `float` and `monetary` as numbers, booleans, dates, datetimes in UTC, `one2many` and `many2many` as JSON text of ids, everything else text. Odoo's `false` in a field that is not boolean is null. |
| Paging | Trama reads every page, 2000 rows per request, and adds `id` to the order. A board query stops at the run limits; set `limit` or a narrow `domain` for boards. |
| Refresh | At most every 60 seconds. |
| Schema | `connection_schema` lists the models (common sales, stock and accounting models first) with their fields, Odoo types and labels; a relational field names its model, such as `Customer → res.partner`. |
| Errors | `detail` holds Odoo's message, `engineCode` the exception name, such as `builtins.ValueError` for a wrong field or domain. |

No tool accepts or returns a secret, and unknown arguments are refused. Never ask the person to paste a token, password or key in the chat.

## Errors

Tool errors are JSON objects `{ "error": { "code", "message", … } }`. Codes:

| code | Meaning | What to do |
|---|---|---|
| `trama_not_running` | The Trama app is not open. | Ask the person to open Trama, then retry. |
| `wrong_project` | You run inside another Trama project than the one open in the window. `openProject` names it. | Ask the person to open your project in Trama; do not edit the other one. |
| `no_project` | Trama has no open project. | Ask the person to open a project. |
| `project_removed` | Trama no longer lists your project. | Ask the person to reopen its folder. |
| `project_busy` | Trama is removing the project. | Wait for removal to finish. |
| `not_ready` | The window is still loading. | Wait a second and retry. |
| `board_not_found` | No board has that id. | Call `board_list`. |
| `revision_conflict` | The board changed since your `revision`. `currentRevision` is included. | `board_get`, re-plan, retry. |
| `invalid_patch` | One or more operations are invalid; nothing was applied. `problems` lists each by operation index (for example `unknown_connection`, `kind_mismatch`, `multiple_statements`, `missing_parameter`, `invalid_spec`, `query_in_use`, `query_without_node`, `plan_limit` for an `everySeconds` below the plan's minimum). | Fix those operations and resend the whole patch. |
| `node_not_found` | `live_node_read` got an id that is not a query or live node of that board, or an export names a node the board does not have. | Call `board_get`. |
| `nothing_to_export` | The board or the chosen nodes have no notes or views to draw. | Export other nodes, or add views first. |
| `invalid_story` | The story does not match its schema; `message` names each field. | Fix those fields and call `story_export` again. |
| `invalid_arguments` | The arguments do not match the tool schema. | Fix the arguments. |
| `timeout` | The window did not answer in time. | Retry once. |
| `connection_not_found` | No connection has that id. | Call `connection_list`. |
| `invalid_connection` | The server refused the connection; `message` says why (for example a target that is not https). | Fix the arguments. |
| `connections_unavailable` | The local connection store could not be opened. | Retry once; if it persists, tell the person. |
| `not_found` | No connection or operation has that id. | Call `connection_list` or `operation_list`. |
| `inactive` | The connection or operation is switched off. | Tell the person. |
| `not_supported` | The connection type cannot run this operation kind here (`SQL` on PostgREST, `HTTP_GET` on a database). | Use the type's operation kind. |
| `credential_unusable` | The stored credential is missing or cannot be sent by this connection (an API-key header other than `authorization`, `x-api-key` or `apikey`). | Call `connection_open` on the connection so the person fixes it. |
| `upstream_failed` | The target or database refused, redirected or did not answer rows. `status` holds the HTTP status, `stage` where it failed, `engineCode` and `detail` the database's own code and text, `position` (PostgreSQL) the 1-based character in the statement where it failed. | Fix the path, statement or parameters; stage `auth` means the credential was refused. |
| `limit_exceeded` | The answer passed a time, row, size or column limit, or a BigQuery run would bill more than the connection's cap. | Narrow the operation with parameters or a `select` const. |
| `busy` | 8 operations are already running, every connection of the pool stayed in use, or BigQuery refused the run for a quota or rate limit. | Retry in a moment, or raise `poolMaxConnections` if the person agrees. |

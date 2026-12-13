# Method: data preparation

Apply this method together with the conduct rules of `discovery_guide` and with the method of the person's question. It does not answer a question by itself: it builds tables that the boards of the other methods read. `board_reference`, section Data preparation, lists every field, operation, tool and error.

## When it applies

A step of the plan needs data that no single connection can give:

- the data is in files (a spreadsheet, a CSV export);
- it is in two or more systems, and one query cannot join them;
- the systems name the same thing with different codes;
- a series the analysis needs is not stored and must be rebuilt (stock from movements, a state from events);
- a query on the source is too slow or too large to repeat on every board.

Use the person's words for sources, steps and tables. Say "preparación de datos", "fuente", "paso", "tabla". Do not say ETL, pipeline or dataset.

Sources, steps and tables of a board share one name space. Name a source after its system and the file's content (`viajes_tms`, `recepciones_erp`), and keep the person's word for the table (`viajes`, `recepciones`).

Opening questions, at most three in a turn:

| # | Question | What the answer gives |
| --- | --- | --- |
| 1 | Which system or file records each thing the plan needs? | One source per role of the method in use. |
| 2 | Who exports each file, and how often does it change? | Who to ask; how often the source is loaded again. |
| 3 | Which code names the same truck, product or supplier in each system? | The keys of the joins, and the mappings that are missing. |
| 4 | Which period should the first version cover? | The size of the first load. |
| 5 | Is there a total in the source system we can compare with? | The control totals of the data confidence board. |

Ask for files at the time the conduct rules allow you to ask for a connection (rule 10).

## Start before the files arrive

Show the person where the work is going before the real files exist.

1. `board_create` a board named "Preparación · <subject>" in the person's words. Put sources, steps and tables on this board, not on the analysis boards.
2. For each source the plan names, add a `source` node with `expects` (the columns you need, with types) and `example` rows that look like the person's operation. Declare each column with the type the file will have when it arrives: a date in a local format arrives as `text`. Ask the person for the file in one sentence.
3. Add the steps and the tables, then `prep_run`. Build the analysis boards on the tables through the connection `proyecto`.
4. Tell the person once, in one sentence, that the figures on those boards are examples until each file arrives. Never state a figure from example or sample data in the chat.
5. When a file arrives, profile it, load it, fix the steps that the real columns break, and run again. Report which tables became complete.

A table is `example` while any source behind it holds example rows. It is `sample` while a run worked on part of the rows or a query source was cut by its row limit. Otherwise it is `complete`. Read it in `prep_status` and `prep_tables`. A finding needs complete data.

## Sources

Profile a file before you build on it: `prep_file_profile`. Read in the answer:

| Look at | What to do |
| --- | --- |
| Header row | Reports carry title rows above the column names: set `origin.headerRow` (counted from 1). Filter totals rows at the bottom in a step. A header on two rows: see below. |
| Sheets | A workbook is profiled one sheet at a time: the first, or `options.sheet`. A file with several sheets needs one source per sheet, each with its `origin.sheet`. |
| Types | A date or a number read as `text` has a format the reader did not recognise (`13-01-2026 08:30`, `1.234,5`). Convert it in a `clean` step. |
| Dates read as `date` | The reader takes `01/02/2026` as 1 February. Check a few dates with the person when the source may write month first. |
| Completeness | A key column that is not complete cannot be a key. |
| Samples of code columns | The first five distinct non-empty values in file order. Leading zeros, dashes, case, accents and trailing spaces show here: they are the differences between systems. |
| Rows | Compare with what the person expects for the period. |

After loading, `prep_profile` gives the exact count of distinct values per column; a key column has as many as rows.

A header on two rows has a group name on the first row over the first column of each group, and sub-columns that repeat on the second row:

```
;Harina;;Azúcar;
Día;Plan;Real;Plan;Real
```

1. `prep_file_profile` with `headerRow: 1` gives the group names in order: `column_1`, `Harina`, `column_3`, `Azúcar`, `column_5`. An empty cell becomes `column_<position>`.
2. Set `headerRow: 2` on the source. The repeated names get `_2`, `_3` in order: `Día`, `Plan`, `Real`, `Plan_2`, `Real_2`.
3. In a `reshape` step, give each group its name by position:

```sql
select "Día" as dia, 'Harina' as material, Plan as plan, Real as real from plan_consumo
union all
select "Día", 'Azúcar', Plan_2, Real_2 from plan_consumo
```

A file reaches a source in two ways. The person drops it on the waiting source in Trama. Or you call `prep_load_file` with the path of a file inside the project folder, relative to that folder. Do not ask the person to type paths: when they say the file is in the project folder, find it yourself. When the person gives a short mapping or list in the chat, write it as a CSV file in the project folder and load it into its own source.

For data in a connection, add a query node with the statement and an edge from it to a `source` whose origin is `query`. Only SQL connections feed a source: PostgreSQL, MySQL, MariaDB, BigQuery and SQLite. A ModularIoT or other HTTP query fails with `http_source`; a query on `proyecto` fails with `project_source`, because its tables are already prepared. Filter by period in the statement.

A query source reads up to 5,000,000 rows. Past that it stops, and the source and everything after it are `sample`: narrow the period, or group in the statement. The source is read on its first run and again only with `reload` in `prep_run`.

The query's columns keep their types: numbers, integers, dates, datetimes and booleans arrive typed, and codes with leading zeros stay text. JSON and array columns arrive as text. A timestamp with time zone arrives converted to UTC, without zone; a timestamp without zone arrives as stored. Binary columns are refused with `query`: cast them in the statement.

Changing `sheet`, `headerRow`, `delimiter` or `encoding` of a source takes effect when the file is loaded again: call `prep_run` with the source in `reload`.

## Steps

One technique per step. The title says what the step does, and `says` is one sentence a manager understands. A person must be able to follow the whole preparation by reading titles and sentences only.

A step's `code` is one SELECT over its inputs; each input is a view named by the input node's `name`. Use DuckDB SQL; `with`, `qualify`, `unpivot` and `pivot` work.

Set `main` and `key` on a step that should keep each row of its main input. Trama then counts the rows of `main` whose key is missing from the result, shows them as "N fuera" and lists them in `prep_rows` tab `out`. The key columns must have the same names in `main` and in the result.

| Technique | Use it to | Pattern |
| --- | --- | --- |
| `clean` | Give columns their type and one spelling | `try_strptime(llegada, '%d-%m-%Y %H:%M')`; several formats: `try_strptime(fecha, ['%d-%m-%Y %H:%M', '%d/%m/%Y'])`; decimal comma: `try_cast(replace(replace(km, '.', ''), ',', '.') as double)`; codes: `regexp_replace(upper(camion), '[^A-Z0-9]', '', 'g')`; empty text: `nullif(trim(x), '')` |
| `map` | Translate the codes of one system into the other's with a mapping table | `select v.*, e.codigo_erp from viajes v left join equivalencias e on strip_accents(lower(trim(v.proveedor))) = strip_accents(lower(trim(e.nombre_tms)))` |
| `join` | Put together records of two sources | By key: `left join recepciones using (camion)`. Nearest later record: `asof left join recepciones r on v.camion = r.camion and r.recibido >= v.llegada`. By window: `left join recepciones r on v.camion = r.camion and r.recibido between v.llegada and v.llegada + interval 12 hour` |
| `stack` | Put files with the same meaning one under the other | `select * from enero union all by name select * from febrero`; a column missing in one file is empty in its rows |
| `group` | Change the grain | `select dia, material, sum(toneladas) as toneladas from movimientos group by all` |
| `compute` | Rebuild a series or add a measure | Running balance over a complete calendar: see below |
| `reshape` | Turn columns into rows or rows into columns | `unpivot plan on columns(* exclude (dia)) into name material value toneladas`; back: `pivot movimientos on material using sum(toneladas) group by dia` |
| `filter` | Keep the rows the analysis is about | State the rule in `says`: "Deja fuera los viajes anulados." |
| `program` | What SQL cannot express | A Python program; see Python steps |

Running balance per material and day, with days without movements included:

```sql
with dias as (
  select cast(range as date) as dia
  from range(date '2026-01-01', date '2026-07-01', interval 1 day)
),
diario as (
  select d.dia, i.material, i.inicial, coalesce(sum(m.toneladas), 0) as neto
  from dias d cross join inicial i
  left join movimientos m on m.dia = d.dia and m.material = i.material
  group by all
)
select dia, material,
       (inicial + sum(neto) over (partition by material order by dia))::double as saldo
from diario
```

`range` leaves out its end date and gives timestamps, hence the cast. To keep only some days, filter in a later step or with `qualify`: a `where` in this select runs before the running sum.

Rules for mappings and joins:

- A `left join` keeps every row: rows without a match stay with an empty column and are not "fuera". Count them with a `complete` check on the mapped column, and read them with `prep_rows` tab `check:<i>`. Use an inner join with `main` and `key` when the step should drop them and list them in `out`.
- Know the grain of both sides before joining. After the join, a `unique` check on the key of the main input must pass. `duplicates` above zero in `prep_status` means the other side has several rows per key: fix the key or group the other side first.
- A join by window gives one row per record inside the window. Keep one with `qualify row_number() over (partition by v.viaje_id order by r.recibido) = 1`.
- An `asof` join has no upper limit: it takes the next record even days later. Add the gap as a column and check it, or join by window.
- A join by time needs both clocks in the same time zone. Convert local time to UTC with `timezone('America/Santiago', llegada)::timestamp`, and say in the table description which zone the table uses.

Remove repeated records with `qualify row_number() over (partition by <key> order by <newest first>) = 1`, and say in `says` which record stays.

## Layout

- Put each chain (a source, its steps, its table) on its own row, left to right.
- Place each input to the left of the step that reads it.
- Place a step that reads many nodes to the right of all of them and below the rows it reads from, so its bands do not cross other cards.
- Check the bands with `board_snapshot` on the region of the preparation.

## Checks

Add checks where a wrong result would change a finding:

| Check | Where |
| --- | --- |
| `unique` on the key | After every join and on every table |
| `complete` | On the columns the boards group or filter by, and on every mapped column |
| `condition` | Ranges and rules of the business: `toneladas between 0 and 40`, `llegada >= salida`. In a step it can read another input: `proveedor in (select codigo from proveedores)` |

A row where the condition is empty fails it. A failed check does not stop the run. Read the failing rows with `prep_rows` (tab `check:<i>`, counted from 0), find the cause, and either fix the step or record the limit.

## After every run

1. Call `prep_status` every few seconds until `run.id` is the `runId` of `prep_run` and `run.status` is `done`, `error` or `cancelled`. The run stays in `prep_status` until the next run starts. Each node is `done`, or has the error of what failed; errors name the column, value or input involved. Fix that and run again.
2. For each step with `leftOut` above 0: `prep_rows` with tab `out`. A step with `key` always has `leftOut`; 0 means no row was left out. Group the rows by the likely cause. Then fix the step, ask the person for the missing mapping, or record the count as a limit.
3. Compare control totals with the source system when the person gave one.
4. Write on the data confidence board of the question: each source with its period, rows and date of load; each join with its match rate (rows out of rows in); each failed check with its count; the quality of each table.

## Tables

Publish only what boards read. A table has:

- a name in the person's words, lower case with underscores (`viajes`, `stock_diario`); it is unique in the project;
- a `description` that states the grain: "Una fila por viaje de reparto.";
- a `columns` description for every column that is not obvious, with its unit.

Boards read tables through the connection `proyecto` with DuckDB SQL: `select semana, sum(toneladas) as toneladas from viajes group by all`. `connection_schema` on `proyecto` lists them with their descriptions. Differences from PostgreSQL that matter on boards:

| Write | Because |
| --- | --- |
| `group by all` | Groups by every column that is not aggregated. |
| `date_trunc('week', dia)::date` | `date_trunc` gives a timestamp; weeks start on Monday. |
| `7 // 2` | `//` divides whole numbers; `7 / 2` gives 3.5. |
| `strftime(dia, '%d/%m')` | The value comes first, the format second. |
| `sum(toneladas)::bigint` | A sum of whole numbers is a 128-bit integer, and readings return it as text. |
| `date_diff('minute', salida, llegada)` | Minutes between two timestamps; `dia_b - dia_a` gives days between two dates. |

## Python steps

Use Python only when SQL cannot express the step: an optimisation, a statistical fit, a format SQL cannot read. Set `language: "python"` and `technique: "program"`. The program:

- starts with a script header (`# /// script`) before any code;
- lists every dependency pinned with `==` to one version, for example `"pyarrow==26.0.1"`;
- uses only packages that publish wheels: Trama does not build packages from source;
- reads each input from `entrada/<input name>.parquet`;
- writes its result to `salida.parquet` in its working folder;
- reaches no network and reads no other files while it runs;
- finishes within 30 minutes and writes at most 5,000,000 rows.

Trama installs the dependencies before the run, with network access. The program then runs offline, with an empty environment. `board_reference`, section Data preparation, has a complete program.

The step waits as `needs_review` until the person approves the program in Trama; its card says "Espera tu revisión". You cannot approve it. Tell the person in one sentence what the program does and that it waits for their review. The steps after it stay `stale` until then. A changed program waits for approval again.

The result counts rows in, left out and duplicates, and runs checks, as a SQL step does. Read the error code in `prep_status` and act as the reference says.

## Limits

- Preparation runs on the person's computer while Trama is open.
- A source changes only when it is loaded again.
- A shared board shows the rows this computer last read from project tables; they change only while Trama is open here.
- A step's result cannot be read on `proyecto`. To count or aggregate it, publish a table from it; `prep_rows` pages through it 200 rows at a time.

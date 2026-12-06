# Method: material flow

Apply this method together with the conduct rules of `discovery_guide`. Use the person's names for stages, units, places and parties everywhere: on boards, in questions and in findings.

## When it applies

The person asks about goods that move between places: how much moves, where it waits, how long each stage takes, whether deliveries keep the promise, where goods are lost, what transport costs, or how stock behaves.

Opening questions, at most three in a turn, in this order:

| # | Question | What the answer gives |
| --- | --- | --- |
| 1 | What unit moves through your operation: a box, a pallet, a container, a product or an order? | The unit that flows. |
| 2 | Which places and stages does it pass through, from start to end? | The stages of the plan and the network. |
| 3 | Which systems record each stage? | The sources to connect later. |
| 4 | What do you promise to your customer: a date, a time window, a lead time, complete orders? | The basis of the promise analyses. |
| 5 | Which decision will someone make with the answer? | The decision line of the question note; which analysis comes first. |
| 6 | Does anyone on your team already suspect a cause? | The hypotheses on the plan board. |

Build the plan board after the first answers. A typical route, renamed in the person's words and cut to their question:

1. Data confidence.
2. Flow map by stage.
3. The analyses the question and the hypotheses point to (promise, network, inventory, paths or cost), one step each.

The route ends with its last analysis. Findings go to the Findings note of the plan board, not to a step.

## Roles to find in the data

Each role is a kind of record the analyses need. A role may be absent: keep going with the analyses that do not need it, and mark the others as without data.

| Role | What it is | How to recognise it in an unknown schema | Ask the person when it is ambiguous |
| --- | --- | --- | --- |
| Place | A site, warehouse, zone, dock, bin, customer point, hub or port, often nested. | Tables of locations, warehouses, branches, centres; columns with address, coordinates, parent code, type. | "Is a <code> a warehouse, a zone inside it, or a customer address?" |
| Product | What is stocked or sold, with unit, weight, volume, value, category. | Item or article masters; SKU, unit of measure, weight, dimensions. | "Do you count stock in units, boxes or kilos?" |
| Party | Client, supplier, carrier, consignee. | Customer, vendor, carrier masters; tax id columns; role or type codes. | "Is this field your customer or your customer's consignee?" |
| Order line | A requested quantity of a product, with requested and promised dates. | Order header and line tables; quantity requested; requested, promised or committed date. | "Which date do you promise: the requested one or a date you confirm?" |
| Shipment | A consignment from an origin to a destination, with planned and actual times. | Delivery, dispatch, consignment, waybill tables; origin, destination, planned and actual dates, status. | "Does one shipment ever travel on more than one vehicle?" |
| Handling unit | A box, pallet or container that carries goods, possibly nested. | Package, pallet, container, license plate tables; parent unit column; SSCC-like codes; per-unit state. | "When you say one unit, do you mean a box or the pallet it sits on?" |
| Stock movement | One signed change of stock: product, quantity, from, to, time. | Append-only ledgers: movement type, signed quantity or debit/credit flag, posting date. | "Which movement types are receipts and which are issues?" |
| Stock snapshot | Quantity on hand per product and place at a time. Usually derived from movements. | On-hand or balance tables; often missing. | "Is there a stock count we can compare the derived stock with?" |
| Event | Something that happened to an order, shipment, unit or trip, at a time and place. | State history tables; columns state or step plus a timestamp; audit or tracking logs. | "Which state means the unit entered the warehouse, and which means it left?" |
| Trip and stop | One vehicle's journey and the places it visits in order. | Trip, route, voyage, freight order tables; stop or leg tables with sequence; vehicle and driver ids. | "Is every stop recorded, or only the final destination?" |
| Value | Price, cost or tariff attached to goods or to transport. | Amount, price, tariff, cost columns; currency code. | "Is this amount what you charge or what you pay the carrier? In which currency?" |
| Capacity | What a vehicle, dock or place can hold. | Vehicle or trailer types with payload, volume; dock or bin capacity. | "Do you fill trucks by weight or by volume first?" |

Reference models that define these roles, for your own mapping: GS1 EPCIS 2.0 and CBV (events: what, when, where, why; business steps such as receiving, storing, picking, loading, shipping, arriving), Open Trip Model 5 (trip, stop, consignment, actor), SAP (material documents, deliveries, handling units, freight orders), Odoo `stock` (move, move line, quant, package, picking).

## Probing an unknown source

Get the connection as the Connections section of `discovery_guide` says, at the time its conduct rules allow. Then use `connection_schema`, then `query_run` with read-only, aggregated statements. Keep each answer small: the run limits are 20 seconds by default and 5,000 rows. Write each result that matters on the data confidence board, and say no figure in the chat before that board exists.

Order:

| # | Probe | Pattern (PostgreSQL) |
| --- | --- | --- |
| 1 | Table sizes | `select relname, reltuples::bigint from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = '<schema>' and c.relkind in ('r','p','m') order by 2 desc` |
| 2 | Grain of a candidate table | `select count(*), count(distinct <key>), count(distinct (<key>, <version_col>)) from <table>` and look for an active or current flag. |
| 3 | State and type columns | `select <col>, count(*) from <table> group by 1 order by 2 desc limit 50` |
| 4 | Timestamp columns | `select min(<ts>), max(<ts>), count(<ts>)::float / count(*) as filled from <table>`; read the column type (`timestamp` or `timestamptz`). |
| 5 | Time zone | Compare the same moment in two sources: `select percentile_cont(0.5) within group (order by extract(epoch from b.<ts> - a.<ts>) / 3600) from <a> a join <b> b on b.<key> = a.<key>`. A whole number of hours that changes with daylight saving means local time stored as UTC. |
| 6 | Join keys and match rate | `select count(*) as rows, count(b.<key>)::float / count(*) as matched from <a> a left join <b> b on b.<key> = a.<fk>` |
| 7 | Time coverage | `select date_trunc('month', <ts>) m, count(*) from <table> where <ts> >= now() - interval '24 months' group by 1 order by 1` |
| 8 | Freshness | `select max(<loaded_or_created_at>) from <table>`; compare with now and with the other tables. |
| 9 | Split by business unit | Repeat 3, 7 and 8 grouped by the column that separates companies, branches or clients. |

Sampling rules for large tables (more than about 1 million rows):

- Use `reltuples` for sizes, not `count(*)`.
- Filter on a recent window (for example the last 90 days) on an indexed timestamp.
- For distributions use `tablesample system (1)` and say on the board that it is a sample.
- Raise `timeoutSeconds` (up to 120) only for a single heavy aggregate, and tell the person.
- Aggregate in SQL. Never pull raw rows to count them.

## Analyses

| Group | Analysis | Question in plain words | Roles | Calculation | Standard | Parameters the person decides | Does not allow to conclude |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Demand | Volume moved | How much moves per product, client or lane per period? | Order line or shipment, product or party, place | Sum of quantity, weight or units per group and period. | No standard definition. | Unit of volume; period; which flows count (sales, transfers, returns). | Why volume changed. |
| Demand | Demand pattern | Is demand regular, erratic, intermittent or lumpy? | Order line, product | Per product: ADI (average interval between periods with demand) and CV² of non-zero quantities. | Syntetos–Boylan classification (cut-offs ADI 1.32, CV² 0.49). | Period (day, week); minimum history. | Future demand. |
| Demand | Forecast error | How far was the plan from what happened? | Order line, a stored forecast | WAPE = Σ\|actual − forecast\| / Σ actual; bias = Σ(forecast − actual) / Σ actual. | No standard definition; WAPE and bias are common practice. | Horizon and level of the forecast. | Whether a different forecast would be better. |
| Inventory | Stock on hand | How much is where now? | Stock snapshot, or stock movement | Snapshot, or the running sum of signed movements per product and place. | No standard definition. | Stock statuses that count (available, blocked, in quality). | Whether the derived stock matches a physical count, unless one is compared. |
| Inventory | ABC | Which products carry most of the value or volume? | Product, stock movement or order line, value | Rank by value; cumulative share; A up to the first cut, B to the second, C the rest. | Pareto principle; no standard cut-offs. | Measure (value, units, picks); cut-offs (for example 80 / 95 %). | Which products matter for service. |
| Inventory | XYZ | How variable is each product's demand? | Order line or issues, product | Coefficient of variation of demand per period. | No standard cut-offs. | Period; cut-offs. | Causes of variability. |
| Inventory | Turnover and days of supply | How fast does stock turn? | Stock snapshot, issues, value | Turnover = cost of goods issued / average inventory value. Days of supply = on hand / average daily usage. | ASCM (APICS) Dictionary; SCOR inventory days of supply. | Period; value basis (cost or units). | Whether stock is too high for the service promised. |
| Inventory | Dwell in warehouse | How long does a unit stay? | Event or stock movement, handling unit | Exit time − entry time per unit; median and 90th percentile. | No standard definition. | Which events are entry and exit. | Why units wait. |
| Inventory | Safety stock and reorder point | How much buffer does each product need? | Order line or issues, lead times | SS = z × σ_d × √L; ROP = d̄ × L + SS (demand variability only). | Textbook formula; no standard body. | Service level (z); lead time L; review period. | Correct buffers when lead time also varies, unless σ_L is added. |
| Inventory | Slow movers | Which products did not move? | Stock snapshot, stock movement | Products with stock and no issue in N days. | No standard definition. | N days. | Whether they are obsolete. |
| Flow and time | Cycle time per stage | How long does each stage take, and how much does it vary? | Event | Per unit: next stage time − this stage time; median and 90th percentile per stage. | Dock-to-stock time: WERC DC Measures. Order fulfilment cycle time: SCOR RS.1.1. Other stages: no standard definition. | Stage boundaries (which event opens and closes each stage). | Value-added time, unless stages are classified as work or wait. |
| Flow and time | Bottleneck | Where does work pile up? | Event | Stage with the highest 90th percentile and the most units inside at a time. | No standard definition. | Stage boundaries. | The cause; capacity is often not recorded. |
| Flow and time | Queues at docks | How long do vehicles or units wait before service? | Event or trip and stop, place | Service start − arrival per visit. | No standard definition. | Which timestamps are arrival and service start. | Wait caused by appointment no-shows, unless appointments are recorded. |
| Flow and time | Real path against designed path | Do units follow the designed sequence? | Event | Variants: ordered list of steps per unit; share of units per variant; share on the designed path. | Process mining (event log of case, activity, timestamp); no standard metric. | The designed path. | Why units deviate. |
| Network and transport | Origin-destination matrix | What moves from where to where? | Shipment, place | Sum of volume per origin and destination per period. | No standard definition. | Place level (site, city, region). | Lane cost, unless value is present. |
| Network and transport | Load factor | How full do vehicles travel? | Trip, shipment or handling unit, capacity | Weight or volume loaded / vehicle capacity, per trip. Average load = tonne-km / laden vehicle-km. | Eurostat road freight statistics; EEA load factor indicator. | Weight or volume; include empty running or not. | Whether a fuller truck was possible, given time windows. |
| Network and transport | Empty running | How much distance runs empty? | Trip, stop | Empty vehicle-km / total vehicle-km. | Eurostat. | What counts as empty (no load, or repositioning trips). | Anything, when repositioning trips are not recorded. |
| Network and transport | Consolidation | How many shipments share a vehicle? | Trip, shipment | Shipments per trip; trips with one shipment and low load factor. | No standard definition. | Load factor threshold. | Feasibility of consolidating, given promises. |
| Network and transport | Delivery point clustering | Which delivery points group by zone? | Place with coordinates, shipment | Group points by distance (grid or k-means outside SQL) and sum volume per group. | No standard definition. | Zone size or number of groups. | Optimal routes. |
| Service | On time | Did it arrive when promised? | Shipment or order line, promised date | Share of deliveries with actual ≤ promised + tolerance. | Delivery performance to customer commit date: SCOR RL.2.2. | Promised date field; tolerance; level (order, line, unit). | Cause of lateness. |
| Service | OTIF | Was it on time and complete? | Order line, shipment | Orders delivered on time and in full / orders delivered. | No standard definition: the on-time window and the in-full level are the person's, often by contract. | On-time window; in-full level (order, line, unit). | Comparison with other companies' OTIF. |
| Service | Perfect order | Was everything right? | Order line, shipment, event (incidents, documents) | Perfect orders / total orders; perfect = complete, on time, correct documents, undamaged. | SCOR RL.1.1. | Which incidents break an order. | Anything about parts not recorded (documents, damage). |
| Service | Fill rate | How much of what was ordered was shipped? | Order line, shipment | Line fill = lines shipped complete / lines ordered. Unit fill = units shipped / units ordered. | ASCM (APICS) Dictionary. | Line or unit level. | Whether the gap was stock or allocation. |
| Service | Carrier and supplier performance | Who keeps the promise? | Shipment, party | On time and fill rate per carrier or supplier and lane. | As On time and Fill rate. | Minimum shipments per group to report. | Causes, on small groups. |
| Service | Losses (mass balance) | Where do goods disappear between stages? | Stock movement or event, per stage | Per stage and period: in − out − change in stock. | No standard definition. | Tolerance; unit (units, kilos). | Theft or damage, unless reason codes exist. |
| Service | Incidents and anomalies | What went wrong and how often? | Event with incident or reason codes | Count per code, stage, lane and period. | No standard definition. | Which codes are incidents. | Root cause. |
| Cost and risk | Cost per unit and lane | What does moving one unit cost? | Trip, shipment, value | Trip cost / units carried, per lane. | No standard definition. | Unit; cost basis (paid, tariff). | Landed cost, unless all cost elements are present. |
| Cost and risk | Bullwhip | Does variability grow upstream? | Order line at two stages | Variance of orders upstream / variance of demand downstream, same period. | Bullwhip ratio; no standard body. | Period; the two stages. | Its cause. |
| Cost and risk | Causes of delay | Which factors go with lateness? | Shipment, event, party, place | Late share per factor (lane, carrier, weekday, stage that ran long). | No standard definition. | Lateness definition. | Causation. |
| Clustering | Products, clients, trips | Which ones behave alike? | Product, party, trip | Build one feature row per item in SQL (demand pattern, order frequency, time profile); group by quantiles, or cluster outside SQL. | No standard definition. | Features; number of groups. | That the groups are stable over time. |

## Boards of the method

Lay each board out left to right. One query node per query; views to its right. Use only the view kinds in `board_reference`.

| Board | Content | Views |
| --- | --- | --- |
| Data confidence | One row per check: source, table, rows, first and last date, last load, fill share of key columns, match rate of each join used, sample or full. | `table` with `formats` rules on fill and match columns (for example below 0.9 `aviso`, below 0.5 `critico`); `heatmap` of rows per source and month (`key` source, `time` month, `value` rows) for coverage gaps. A note per known limit. |
| Flow map | Stages left to right, in the person's order and words. For each stage: volume in, amount there now, time spent (median and 90th percentile), losses or deviations. | One note per stage in a row (name, the events that open and close it); under it a `table` with one row per stage in that order (`columns` stage, volume_in, now, median_h, p90_h, lost); a `sankey` of transitions between stages (`source`, `target`, `value`). |
| Network | Origin-destination, load factor, cost per unit. | `sankey` or `graph` of origin → destination with volume; `map` of places when coordinates exist; `table` of lanes with load factor and cost per unit (`display: "bar"` on load factor); `ranking` of lanes by volume. |
| Promise | Arrival against commitment, by carrier and lane; incidents. | `timeseries` of on-time share per week; `ranking` of carriers by on-time share (`order: "asc"`); `heatmap` of lane × week on-time share; `table` of incidents by code. |
| Paths | Real sequences against the designed one. | `table` of variants (path, units, share, on the designed path yes or no); `sankey` of step → next step; `timeline` of a sample of units (`key` unit, `time` step start, `state` step). |

## SQL patterns (PostgreSQL)

Placeholders in angle brackets. Filter on `<active_flag>` when a table keeps versions.

Stage times from an event table:

```sql
with e as (
  select <unit_id> as unit, <stage_col> as stage, <ts> as at,
         lead(<ts>) over (partition by <unit_id> order by <ts>) as next_at
  from <events>
  where <ts> >= now() - interval '90 days'
)
select stage,
       count(distinct unit) as units,
       percentile_cont(0.5) within group (order by extract(epoch from next_at - at) / 3600) as median_h,
       percentile_cont(0.9) within group (order by extract(epoch from next_at - at) / 3600) as p90_h,
       count(*) filter (where next_at < at) as negative
from e
where next_at is not null
group by stage
```

Units in each stage now (the stage of their latest event):

```sql
select stage, count(*) as now
from (select distinct on (<unit_id>) <unit_id>, <stage_col> as stage
      from <events> order by <unit_id>, <ts> desc) last
where stage not in (<closing stages>)
group by stage
```

Transitions for a `sankey` and variants for the paths board:

```sql
with e as (
  select <unit_id> as unit, <stage_col> as stage,
         lead(<stage_col>) over (partition by <unit_id> order by <ts>) as next_stage
  from <events> where <ts> >= now() - interval '90 days'
)
select stage as source, next_stage as target, count(*) as value
from e where next_stage is not null and next_stage <> stage
group by 1, 2 order by 3 desc limit 150
```

```sql
select path, count(*) as units, round(count(*) * 100.0 / sum(count(*)) over (), 1) as share
from (select <unit_id>, string_agg(<stage_col>, ' > ' order by <ts>) as path
      from <events> where <ts> >= now() - interval '90 days' group by 1) p
group by path order by units desc limit 50
```

Stock derived from movements:

```sql
select <product_id>, <location_id>, sum(<signed_qty>) as on_hand
from <movements>
where <posted_at> <= <as_of>
group by 1, 2
having sum(<signed_qty>) <> 0
```

On time and in full, with the person's definitions as parameters (`$1` tolerance in hours). It assumes one shipment per order; with several, take the last delivery per order first:

```sql
select date_trunc('week', s.<promised_at>) as week,
       avg((s.<delivered_at> <= s.<promised_at> + interval '1 hour' * $1)::int) as on_time,
       avg((s.<delivered_at> <= s.<promised_at> + interval '1 hour' * $1
            and l.shipped_qty >= l.ordered_qty)::int) as otif
from <shipments> s
join (select <order_id>, sum(<ordered>) as ordered_qty, sum(<shipped>) as shipped_qty
      from <order_lines> group by 1) l on l.<order_id> = s.<order_id>
where s.<delivered_at> is not null
group by 1 order by 1
```

ABC by value:

```sql
select <product_id>, value,
       sum(value) over (order by value desc) / sum(value) over () as cumulative_share
from (select <product_id>, sum(<qty> * <unit_value>) as value
      from <issues> where <posted_at> >= now() - interval '12 months' group by 1) v
order by value desc
```

Load factor per trip:

```sql
select t.<trip_id>, sum(u.<weight>)::numeric / nullif(t.<capacity_weight>, 0) as lf_weight,
       sum(u.<volume>)::numeric / nullif(t.<capacity_volume>, 0) as lf_volume
from <trips> t join <units> u on u.<trip_id> = t.<trip_id>
group by t.<trip_id>, t.<capacity_weight>, t.<capacity_volume>
```

Mass balance per stage:

```sql
select <stage_col>, date_trunc('week', <ts>) as week,
       sum(<qty>) filter (where <direction> = 'in') as qty_in,
       sum(<qty>) filter (where <direction> = 'out') as qty_out
from <stage_movements> group by 1, 2
```

Then add the change in stock of the stage for the same week; the difference is the loss or the gap in the records.

## Pitfalls

| Pitfall | Check | What to do |
| --- | --- | --- |
| The unit that flows is a handling unit, not a product. | Count events per package or pallet against per product. | Measure flow per handling unit; reach products through its contents. |
| Stock exists only as a movement history. | No on-hand table, or one that is stale. | Derive the snapshot from movements; compare with a count when there is one. |
| Two systems store times in different zones. | Probe 5 above. | Convert to one zone before any join or difference. |
| Tables keep versions of each record. | Grain probe: many rows per key; an active or current flag. | Use the active row for current state and all versions for history. |
| Grouping or parent rows never change state. | Rows with one state only, or a parent type. | Exclude them from stage times and counts; ask what they are. |
| Duplicate loads of the same record. | Same key and content loaded more than once. | Keep the latest per key. |
| Mixed units of measure. | Distinct units per column; values off by 100 or 1000. | Convert per table; flag outliers. |
| A few outliers dominate a sum. | Share of the total held by the top 0.1 % of rows. | Use medians and percentiles; cap or exclude outliers and say so. |
| Only part of a multi-stop or multi-leg route is recorded. | Stop sequences; trips per shipment against assignment history. | Mark the route analyses as partial; say which legs are missing. |
| Load factor by weight and by volume differ. | Compute both. | Show both; ask which limits their vehicles. |
| Impossible sequences (arrival before departure). | Count negative durations. | Exclude and report the share on the data confidence board. |
| A source stopped loading or started late. | Coverage and freshness per table. | Limit analyses to the common window; record it. |
| Coverage differs by stage. | Share of units with an event at each stage. | Compare stage times only on units that have both events. |
| Weights are declared, not measured. | Measured weight column empty or near zero. | Say "declared" on every weight figure. |
| Numeric codes stored as text, or the same code used by two record types. | Column types; codes present in two types. | Cast with a numeric check; join on code and type. |
| Repositioning trips are not recorded. | Trips without a shipment; ask. | Do not report empty running without them. |

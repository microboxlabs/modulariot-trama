## ModularIoT connection

`connection_list` includes the connection `modulariot` (type `MODULARIOT`): the person's ModularIoT session and its active organisation (`organization.name`). `session` is `signed_in`, `expired` or `none`; without a session its queries fail with `credential_unusable` and the person signs in from Trama. It needs nothing to configure, keeps no operations, has no schema and no test, and you never see its token.

Queries on it are `HTTP_GET` with a `path` relative to the organisation: `control-tower/map/positions` reads `GET /api/v1/orgs/<active organisation>/control-tower/map/positions`. The organisation is never part of the path or a parameter; switching it in Trama reruns the queries for the new one. A `{name}` path segment takes a declared string or number parameter as one segment.

Answers are shaped into rows: an object answer is one row, object fields become `column.field` columns (for example `signal.state`), deeper objects and lists of objects become JSON text, and the hex point in `location` also gives `location.lon` and `location.lat`. `rows` (a dot path such as `data`) picks the list inside an answer. Row and size caps apply as for other queries.

| Path | Answer | Permission |
| --- | --- | --- |
| `control-tower/map/positions` | One row per asset, its last position: `asset_id`, `location` (with `location.lon`, `location.lat`), `timestamp`, `speed`, `heading`, `is_moving`, `engine_status`, `sensors.engine_status`, `sensors.odometer`, `signal.state` (`online`, `offline`, `unknown`), `signal.offline_since`, `signal.last_frame_at`, `signal.silence_s`, `signal.expected_s`, `symptoms_condition` (0 stable, 1 under observation, 2 compromised, 3 critical, 4 code black), `associate_symptoms` (JSON text: `symptom_name`, `icu_condition`), `trip_id`, `in_trip`, `driver_name`, `carrier_name`, `route`, `speed_limit`, `speed_limit_zone`, `speed_limit_source`, `speed_limit_condition`, `telcom_gps_provider`, and other fleet fields. `speed_limit*` are absent when the organisation uses only the evaluator's cases. | Control Tower view or geographic view |
| `control-tower/map/assets/{unidad}/signal` | One row: `state`, `offline_since`, `last_frame_at`, `silence_s`, `expected_s`. 404 when the asset is not among the organisation's positions. | Control Tower view |
| `control-tower/map/summary` | One row of service, fleet and symptom totals. | Control Tower view or geographic view |
| `control-tower/map/conditions` | One row of symptom counts by condition; optional `from`, `to` (ISO-8601) and `operator` (`required`, `none`, `all`) parameters. | Control Tower view |
| `control-tower/map/assets/{unidad}/positions` | The asset's positions, oldest first: `from` and `to` (ISO-8601 with offset, at most 7 days apart) are required parameters. Rows have `assetid`, `timestamp`, `speed`, `heading`, `location`, `longitude`, `latitude`, `received_at`, `delay_s`. | Control Tower view |
| `control-tower/map/trips/{viaje}/positions` | The positions of one trip, as the asset's; `assetId` parameter for trips-module trips. | Control Tower view |
| `control-tower/map/trips/{viaje}/geofences` | The trip's geofences. | Control Tower view and trips view |

Errors: `credential_unusable` with status 401 (the session expired), `upstream_failed` with status 403 (the person has no permission in this organisation) or 404 (not found in this organisation).

Boards with queries on `modulariot` cannot be published yet: the share dialog says so.

A map of the fleet, as the platform's geographic view shows it:

1. `add_query` on `modulariot` with `path: "control-tower/map/positions"`, `everySeconds: 30`.
2. `add_query` with `path: "control-tower/map/assets/{unidad}/signal"`, a parameter `{ "name": "unidad", "type": "string", "required": true, "value": "<an asset_id>" }`, `paused: true`, in its own query node.
3. A `map` view: `key` `asset_id`, `lat` `location.lat`, `lon` `location.lon`, `time` `timestamp`, `heading` `heading`, `value` `symptoms_condition` with `rules` `[{"min": 0, "max": 1, "state": "ok"}, {"min": 1, "max": 2, "state": "aviso"}, {"min": 2, "max": null, "state": "critico"}]`, `inactive` `[{"column": "signal.state", "values": ["offline"]}, {"column": "sensors.engine_status", "values": ["false"]}]`, `detail.lookup` on the second query with parameter `unidad`.
4. A `filter` node between the positions query node and the map (and a `table` of the same rows), with a `contains` condition on `asset_id` labelled `Patente`, so the person types a plate to see that vehicle. The "Vista geográfica" template in Trama builds this board.

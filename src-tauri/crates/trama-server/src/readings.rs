//! Rows the owner's desktop read for each query, stored per share and sent to viewers.

use crate::error::{ApiError, ApiResult};
use std::collections::{BTreeMap, BTreeSet};
use trama_board::document::Board;
use trama_board::live::{Origin, Reading, Status, Update};

/// All readings of one publish or one data request together.
pub const MAX_DATA_BYTES: usize = 8 * 1024 * 1024;

/// The readings of queries in `keep`, checked and serialised; others are dropped.
pub fn check(data: BTreeMap<String, Reading>, keep: impl Fn(&str) -> bool) -> ApiResult<Vec<(String, Reading, String)>> {
    let bad = || ApiError::invalid("Una lectura de la pizarra no es válida.");
    let mut out = Vec::new();
    let mut total = 0usize;
    for (id, r) in data {
        if !keep(&id) {
            continue;
        }
        if r.rows.len() > dashboard_core::MAX_ROWS || r.columns.len() > dashboard_core::MAX_COLUMNS || chrono::DateTime::parse_from_rfc3339(&r.at).is_err() {
            return Err(bad().with("queryId", &id));
        }
        let text = serde_json::to_string(&r).map_err(ApiError::internal)?;
        total += text.len();
        if total > MAX_DATA_BYTES {
            return Err(ApiError::new("body_too_large", "Los datos de la pizarra pesan más de 8 MB."));
        }
        out.push((id, r, text));
    }
    Ok(out)
}

/// The state a viewer receives for a query whose rows come from the desktop.
pub fn update(board: &Board, id: &str, reading: Option<Reading>) -> Option<Update> {
    let q = board.queries.get(id)?;
    Some(Update {
        key: id.into(),
        status: Status::Vivo,
        paused: q.paused,
        every_seconds: q.every_seconds,
        timeout_seconds: q.timeout_seconds,
        origin: Origin::Snapshot,
        reading_at: reading.as_ref().map(|r| r.at.clone()),
        reading,
        last_run_at: None,
        next_run_at: None,
        error: None,
        running_since: None,
        queued: false,
    })
}

/// Query ids of `board` whose connection the server holds for this version: the rest show the desktop's rows.
pub fn server_run(board: &Board, connections: &[String]) -> BTreeSet<String> {
    board.queries.iter().filter(|(_, q)| connections.contains(&q.query.connection_id)).map(|(k, _)| k.clone()).collect()
}

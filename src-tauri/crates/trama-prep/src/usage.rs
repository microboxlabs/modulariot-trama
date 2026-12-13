//! Use of one UTC day over several projects: totals of the run logs that started that
//! day, and the size of each project's `datos/` without `.tmp/`.

use crate::layout::{read_json, DATOS};
use crate::run::RunLog;
use serde::Serialize;
use std::path::Path;

#[derive(Serialize, Debug, Default, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub runs: u64,
    pub seconds: u64,
    pub rows_read: u64,
    pub bytes_read: u64,
    pub bytes_stored: u64,
}

fn size(dir: &Path, skip: Option<&Path>) -> u64 {
    let Ok(entries) = std::fs::read_dir(dir) else { return 0 };
    entries
        .flatten()
        .map(|e| {
            let path = e.path();
            match e.file_type() {
                Ok(t) if t.is_dir() && Some(path.as_path()) != skip => size(&path, None),
                Ok(t) if t.is_file() => e.metadata().map(|m| m.len()).unwrap_or(0),
                _ => 0,
            }
        })
        .sum()
}

/// Missing or unreadable project folders add nothing.
pub fn usage<'a>(projects: impl IntoIterator<Item = &'a Path>, day: chrono::NaiveDate) -> Usage {
    let prefix = day.format("%Y-%m-%d").to_string();
    let mut u = Usage::default();
    let mut seconds = 0.0;
    for project in projects {
        let datos = project.join(DATOS);
        u.bytes_stored += size(&datos, Some(&datos.join(".tmp")));
        let Ok(logs) = std::fs::read_dir(datos.join("ejecuciones")) else { continue };
        for log in logs.flatten().filter_map(|e| read_json::<RunLog>(&e.path())).filter(|l| l.started_at.starts_with(&prefix)) {
            u.runs += 1;
            seconds += log.totals.seconds;
            u.bytes_read += log.totals.bytes_read;
            u.rows_read += log.nodes.iter().filter_map(|n| n.rows_in).sum::<u64>();
        }
    }
    u.seconds = seconds.round() as u64;
    u
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::run::{LogNode, LogTotals};
    use crate::types::{Pass, RunStatus};

    fn log(project: &Path, id: &str, started: &str, seconds: f64, rows: &[u64], bytes_read: u64) {
        let node = |(i, r): (usize, &u64)| LogNode { node: format!("n{i}"), name: format!("paso{i}"), pass: Pass::Complete, seconds: 0.1, rows_in: Some(*r), rows_out: Some(*r), bytes_read: 0, bytes_written: 0, error: None };
        let l = RunLog {
            id: id.into(),
            board: "b1".into(),
            status: RunStatus::Done,
            started_at: started.into(),
            finished_at: started.into(),
            engine: "x".into(),
            passes: vec![Pass::Complete],
            nodes: rows.iter().enumerate().map(node).collect(),
            totals: LogTotals { seconds, nodes: rows.len() as u64, errors: 0, bytes_read, bytes_written: 0 },
        };
        let dir = project.join("datos/ejecuciones");
        std::fs::create_dir_all(&dir).unwrap();
        crate::layout::write_json(&dir.join(format!("{id}.json")), &l).unwrap();
    }

    #[test]
    fn totals_count_todays_runs_and_stored_bytes_of_every_project() {
        let root = std::env::temp_dir().join(format!("trama-usage-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (a, b, missing) = (root.join("a"), root.join("b"), root.join("no-existe"));
        log(&a, "r1", "2026-12-13T10:00:00Z", 1.4, &[100, 40], 5000);
        log(&a, "r0", "2026-12-12T23:59:59Z", 9.0, &[7], 9000);
        log(&b, "r2", "2026-12-13T00:00:00Z", 2.3, &[60], 700);
        std::fs::create_dir_all(a.join("datos/.tmp/x")).unwrap();
        std::fs::write(a.join("datos/.tmp/x/grande.bin"), vec![0u8; 10_000]).unwrap();
        std::fs::create_dir_all(b.join("datos/tablas")).unwrap();
        std::fs::write(b.join("datos/tablas/t.parquet"), vec![0u8; 300]).unwrap();
        let logs: u64 = [&a, &b].iter().flat_map(|p| std::fs::read_dir(p.join("datos/ejecuciones")).unwrap().flatten()).map(|e| e.metadata().unwrap().len()).sum();
        let day = chrono::NaiveDate::from_ymd_opt(2026, 12, 13).unwrap();
        let u = usage([a.as_path(), b.as_path(), missing.as_path()], day);
        assert_eq!(u, Usage { runs: 2, seconds: 4, rows_read: 200, bytes_read: 5700, bytes_stored: logs + 300 });
        let _ = std::fs::remove_dir_all(&root);
    }
}

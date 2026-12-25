//! Run reports the platform has not received yet: `datos/isla/informes.jsonl`, one JSON line per
//! run, kept 7 days. They go in batches of up to 100 to `POST /api/v1/trama/islands/runs`.

use jiff::{SignedDuration, Timestamp};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

pub const RUNS_PATH: &str = "/api/v1/trama/islands/runs";
pub const KEEP: SignedDuration = SignedDuration::from_hours(7 * 24);
pub const BATCH: usize = 100;
const TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RunSource {
    pub source: String,
    pub connection: Option<String>,
    pub rows: u64,
    pub bytes: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RunTable {
    pub table: String,
    pub rows: u64,
    pub bytes: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct RunError {
    pub code: String,
    pub stage: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// One run as the platform receives it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RunReport {
    pub id: String,
    pub recipe: String,
    pub request_id: Option<String>,
    pub scheduled_at: Option<String>,
    pub started_at: String,
    pub finished_at: String,
    pub status: String,
    pub seconds: f64,
    pub rows_read: u64,
    pub bytes_read: u64,
    pub sources: Vec<RunSource>,
    pub tables: Vec<RunTable>,
    pub findings_open: usize,
    pub error: Option<RunError>,
}

pub fn path(data: &Path) -> PathBuf {
    crate::identity::folder(data).join("informes.jsonl")
}

pub struct Outbox {
    path: PathBuf,
    lock: Mutex<()>,
}

impl Outbox {
    pub fn new(data: &Path) -> Outbox {
        Outbox { path: path(data), lock: Mutex::new(()) }
    }

    pub fn push(&self, report: &RunReport) -> Result<(), String> {
        let _one = self.lock.lock().unwrap_or_else(PoisonError::into_inner);
        let io = |e: std::io::Error| format!("{}: {e}", self.path.display());
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir).map_err(io)?;
        }
        let mut line = serde_json::to_string(report).map_err(|e| e.to_string())?;
        line.push('\n');
        let mut file = std::fs::OpenOptions::new().create(true).read(true).append(true).open(&self.path).map_err(io)?;
        let len = file.metadata().map_err(io)?.len();
        if len > 0 {
            let mut last = [0u8];
            file.seek(SeekFrom::Start(len - 1)).and_then(|_| file.read_exact(&mut last)).map_err(io)?;
            if last[0] != b'\n' {
                line.insert(0, '\n');
            }
        }
        if let Err(e) = file.write_all(line.as_bytes()) {
            let _ = file.set_len(len);
            return Err(io(e));
        }
        Ok(())
    }

    /// The reports of the file, skipping lines that do not read, and its number of lines.
    fn read(&self) -> Result<(Vec<RunReport>, usize), String> {
        let bytes = match std::fs::read(&self.path) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((vec![], 0)),
            Err(e) => return Err(format!("{}: {e}", self.path.display())),
        };
        let lines: Vec<&[u8]> = bytes.split(|b| *b == b'\n').filter(|l| !l.is_empty()).collect();
        Ok((lines.iter().filter_map(|l| serde_json::from_slice(l).ok()).collect(), lines.len()))
    }

    fn write(&self, reports: &[RunReport]) -> Result<(), String> {
        let mut text = String::new();
        for r in reports {
            text.push_str(&serde_json::to_string(r).map_err(|e| e.to_string())?);
            text.push('\n');
        }
        let tmp = self.path.with_extension(format!("jsonl.tmp-{}", std::process::id()));
        std::fs::write(&tmp, text).and_then(|()| std::fs::rename(&tmp, &self.path)).map_err(|e| format!("{}: {e}", self.path.display()))
    }

    /// The reports not sent yet, oldest first. Reports that finished more than 7 days before
    /// `now`, and lines that do not read, are dropped from the file.
    pub fn pending(&self, now: Timestamp) -> Result<Vec<RunReport>, String> {
        let _one = self.lock.lock().unwrap_or_else(PoisonError::into_inner);
        let (all, lines) = self.read()?;
        let kept: Vec<RunReport> = all.into_iter().filter(|r| r.finished_at.parse::<Timestamp>().is_ok_and(|t| now.duration_since(t) <= KEEP)).collect();
        if kept.len() != lines {
            let _ = self.write(&kept);
        }
        Ok(kept)
    }

    /// Drops the reports with these ids.
    pub fn remove(&self, ids: &HashSet<String>) -> Result<(), String> {
        let _one = self.lock.lock().unwrap_or_else(PoisonError::into_inner);
        let kept: Vec<RunReport> = self.read()?.0.into_iter().filter(|r| !ids.contains(&r.id)).collect();
        self.write(&kept)
    }
}

#[derive(Serialize)]
struct Batch<'a> {
    runs: &'a [RunReport],
}

enum Answer {
    Accepted,
    /// The platform will not take these reports.
    Refused(String),
    /// Try again later.
    Later(String),
}

async fn post(client: &reqwest::Client, url: &str, token: &str, runs: &[RunReport]) -> Answer {
    let body = serde_json::to_vec(&Batch { runs }).unwrap_or_default();
    let answer = client.post(url).bearer_auth(token).timeout(TIMEOUT).header(reqwest::header::CONTENT_TYPE, "application/json").body(body).send().await;
    let response = match answer {
        Ok(r) => r,
        Err(e) => return Answer::Later(format!("La plataforma no responde ({})", crate::events::network(&e))),
    };
    let status = response.status().as_u16();
    match status {
        200..=299 => Answer::Accepted,
        400 | 409 | 413 | 422 => Answer::Refused(format!("La plataforma rechazó el informe ({status}): {}", crate::identity::error_text(&response.text().await.unwrap_or_default()))),
        _ => Answer::Later(format!("La plataforma respondió {status} a los informes de ejecución")),
    }
}

/// Sends the pending reports. A batch the platform refuses goes again one report at a time, and
/// a report it refuses alone is dropped. Returns how many went, or why sending stopped.
pub async fn flush(outbox: &Outbox, client: &reqwest::Client, platform: &str, token: &(dyn Fn() -> String + Sync), now: Timestamp) -> Result<usize, String> {
    let url = format!("{platform}{RUNS_PATH}");
    let mut sent = 0;
    for batch in outbox.pending(now)?.chunks(BATCH) {
        let mut done: HashSet<String> = HashSet::new();
        match post(client, &url, &token(), batch).await {
            Answer::Accepted => done.extend(batch.iter().map(|r| r.id.clone())),
            Answer::Later(why) => return Err(why),
            Answer::Refused(why) if batch.len() == 1 => {
                eprintln!("{why}; se descarta el informe {}", batch[0].id);
                done.insert(batch[0].id.clone());
            }
            Answer::Refused(_) => {
                for one in batch {
                    match post(client, &url, &token(), std::slice::from_ref(one)).await {
                        Answer::Accepted => {}
                        Answer::Refused(why) => eprintln!("{why}; se descarta el informe {}", one.id),
                        Answer::Later(why) => {
                            outbox.remove(&done)?;
                            return Err(why);
                        }
                    }
                    done.insert(one.id.clone());
                }
            }
        }
        sent += done.len();
        outbox.remove(&done)?;
    }
    Ok(sent)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn report(id: &str, finished: &str) -> RunReport {
        RunReport {
            id: id.into(),
            recipe: "isla-demo".into(),
            request_id: None,
            scheduled_at: Some(finished.into()),
            started_at: finished.into(),
            finished_at: finished.into(),
            status: "ok".into(),
            seconds: 1.5,
            rows_read: 7,
            bytes_read: 70,
            sources: vec![RunSource { source: "minimos".into(), connection: None, rows: 4, bytes: 0 }],
            tables: vec![RunTable { table: "isla_stock".into(), rows: 3, bytes: 900 }],
            findings_open: 2,
            error: None,
        }
    }

    #[test]
    fn reports_wait_in_the_file_seven_days() {
        let dir = tempfile::tempdir().unwrap();
        let outbox = Outbox::new(dir.path());
        let now: Timestamp = "2026-12-24T12:00:00Z".parse().unwrap();
        assert!(outbox.pending(now).unwrap().is_empty());
        outbox.push(&report("viejo", "2026-12-17T11:59:59Z")).unwrap();
        outbox.push(&report("justo", "2026-12-17T12:00:00Z")).unwrap();
        outbox.push(&report("nuevo", "2026-12-24T11:00:00Z")).unwrap();
        std::fs::OpenOptions::new().append(true).open(path(dir.path())).unwrap().write_all(b"no es json\n").unwrap();
        let ids = |rs: Vec<RunReport>| rs.into_iter().map(|r| r.id).collect::<Vec<_>>();
        assert_eq!(ids(outbox.pending(now).unwrap()), ["justo", "nuevo"]);
        assert_eq!(std::fs::read_to_string(path(dir.path())).unwrap().lines().count(), 2, "dropped lines leave the file");
        outbox.remove(&["justo".to_string()].into()).unwrap();
        assert_eq!(ids(outbox.pending(now).unwrap()), ["nuevo"]);

        let line: serde_json::Value = serde_json::from_str(std::fs::read_to_string(path(dir.path())).unwrap().trim()).unwrap();
        assert_eq!(line["requestId"], serde_json::Value::Null);
        assert_eq!(line["error"], serde_json::Value::Null);
        assert_eq!(line["sources"][0]["connection"], serde_json::Value::Null);
        assert_eq!(line["findingsOpen"], 2);
        let mut failed = report("fallo", "2026-12-24T11:00:00Z");
        failed.error = Some(RunError { code: "source_failed".into(), stage: "source".into(), message: None });
        assert_eq!(serde_json::to_value(&failed).unwrap()["error"], serde_json::json!({ "code": "source_failed", "stage": "source" }));
    }

    #[test]
    fn a_cut_line_with_an_invalid_byte_hides_no_other_report() {
        let dir = tempfile::tempdir().unwrap();
        let outbox = Outbox::new(dir.path());
        let now: Timestamp = "2026-12-24T12:00:00Z".parse().unwrap();
        outbox.push(&report("antes", "2026-12-24T11:00:00Z")).unwrap();
        std::fs::OpenOptions::new().append(true).open(path(dir.path())).unwrap().write_all(b"{\"id\":\"cort\xc3").unwrap();
        outbox.push(&report("despues", "2026-12-24T11:30:00Z")).unwrap();
        let ids: Vec<String> = outbox.pending(now).unwrap().into_iter().map(|r| r.id).collect();
        assert_eq!(ids, ["antes", "despues"]);
        assert_eq!(std::fs::read_to_string(path(dir.path())).unwrap().lines().count(), 2, "the cut line leaves the file");

        std::fs::remove_file(path(dir.path())).unwrap();
        std::fs::create_dir(path(dir.path())).unwrap();
        assert!(outbox.pending(now).is_err(), "a file that does not read is not an empty queue");
        assert!(outbox.remove(&HashSet::new()).is_err());
    }
}

//! The built-in connection `proyecto`: one SQL statement on the tables the project
//! published, run by the data engine within the row, byte and time limits of any run.

use dashboard_core::operations::{parse_query, OperationKind};
use dashboard_core::schema::{Column, Namespace, Schema, Table};
use dashboard_core::{ConnectionTest, Error, ErrorKind, QueryResult, RunLimits, Stage};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::time::Duration;
use trama_board::live::Quality;
use trama_prep::{Cancel, ColumnType, Prep};

/// The schema the engine creates the table views in.
pub const SCHEMA: &str = "main";

/// The data engine and the folder of the project a query reads; `root` is `None` when no project is open.
#[derive(Clone)]
pub struct ProjectData {
    pub prep: Prep,
    pub root: Option<PathBuf>,
}

pub struct ProjectResult {
    pub result: QueryResult,
    pub quality: Option<Quality>,
}

fn error(kind: ErrorKind, stage: Stage, code: &str, message: impl Into<String>) -> Error {
    Error { kind, message: message.into(), status: None, stage: Some(stage), code: Some(code.into()), detail: None, position: None }
}

fn engine_error(e: trama_prep::Error, timeout: Duration) -> Error {
    match e.code.as_str() {
        "engine_missing" => missing(),
        "timeout" => error(ErrorKind::Limit, Stage::Timeout, "timeout", format!("The statement did not finish within {} seconds", timeout.as_secs())),
        "io" => Error { kind: ErrorKind::Storage, code: Some(e.code), ..Error::new(ErrorKind::Storage, e.message) },
        _ => error(ErrorKind::Upstream, Stage::Query, &e.code, e.message),
    }
}

/// The error a project query fails with while the data engine is not installed.
pub fn missing() -> Error {
    error(ErrorKind::Unsupported, Stage::Config, "engine_missing", "Falta el motor de datos. Instálalo desde una fuente de la pizarra para leer las tablas del proyecto.")
}

fn quality(q: Option<trama_prep::Quality>) -> Option<Quality> {
    match q? {
        trama_prep::Quality::Example => Some(Quality::Example),
        trama_prep::Quality::Sample => Some(Quality::Sample),
        trama_prep::Quality::Complete => None,
    }
}

fn type_name(t: ColumnType) -> &'static str {
    match t {
        ColumnType::Text => "text",
        ColumnType::Number => "number",
        ColumnType::Integer => "integer",
        ColumnType::Date => "date",
        ColumnType::Datetime => "datetime",
        ColumnType::Boolean => "boolean",
    }
}

impl ProjectData {
    fn root(&self) -> Result<&Path, Error> {
        self.root.as_deref().ok_or_else(|| error(ErrorKind::Unsupported, Stage::Config, "no_project", "No hay un proyecto abierto en Trama."))
    }

    pub fn engine_ready(&self) -> bool {
        self.prep.capabilities().binary("engine").is_some()
    }

    /// Runs a query body (`kind: SQL`, a statement, no parameters) on the published tables.
    pub async fn run(&self, query: &Value, limits: RunLimits) -> Result<ProjectResult, Error> {
        let op = parse_query(query)?;
        if op.kind != OperationKind::Sql {
            return Err(Error::new(ErrorKind::Unsupported, "The project connection runs SQL queries"));
        }
        if !op.parameters.is_empty() {
            return Err(Error::new(ErrorKind::Unsupported, "Queries on the project connection take no parameters"));
        }
        let root = self.root()?;
        let statement = op.statement.as_deref().unwrap_or_default();
        let reading = self.prep.project_query(root, statement, limits.max_rows as u64, limits.timeout, &Cancel::default()).await.map_err(|e| engine_error(e, limits.timeout))?;
        let result = dashboard_core::rows_within(reading.rows.rows, &limits)?;
        Ok(ProjectResult { result, quality: quality(reading.quality) })
    }

    /// The published tables as one schema, with the descriptions of their manifests.
    pub fn schema(&self) -> Result<Schema, Error> {
        let root = self.root()?;
        let tables = self
            .prep
            .project_schema(root)
            .into_iter()
            .map(|t| Table {
                name: t.name,
                kind: "table".into(),
                columns: t.columns.into_iter().map(|c| Column { name: c.name, ty: type_name(c.kind).into(), description: c.description }).collect(),
                description: Some(t.description).filter(|d| !d.is_empty()).or(t.title),
            })
            .collect();
        Ok(Schema { read_at: trama_board::live::now(), truncated: false, default_schema: Some(SCHEMA.into()), schemas: vec![Namespace { name: SCHEMA.into(), tables }] })
    }

    pub fn test(&self) -> ConnectionTest {
        if self.engine_ready() {
            ConnectionTest::passed("El motor de datos está instalado.")
        } else {
            ConnectionTest::failed(&missing())
        }
    }
}

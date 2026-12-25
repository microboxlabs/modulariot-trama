//! Queries on the project's published tables (the built-in connection `proyecto`):
//! one view per table, under the lockdown of `datos/tablas/`, at most `max_rows + 1` rows.

use crate::engine::{translate, Cancel, Script};
use crate::error::Result;
use crate::layout::{Layout, TABLES};
use crate::prep::{self, Prep};
use crate::sqltext;
use crate::types::{ProjectReading, SchemaColumn, TableSchema};
use std::path::Path;
use std::time::Duration;

impl Prep {
    /// Runs one SELECT over the published tables. The caller turns a reading with
    /// more than `max_rows` rows into its limit error.
    pub async fn project_query(&self, project: &Path, text: &str, max_rows: u64, timeout: Duration, cancel: &Cancel) -> Result<ProjectReading> {
        let engine = self.engine()?;
        let layout = Layout::new(project);
        let tables = prep::published(&layout);
        let body = sqltext::one_statement(text, "The query")?;
        let mut script = Script::within(TABLES);
        for t in &tables {
            let data = layout.table(&t.name).join("datos.parquet");
            script.exec(format!("CREATE VIEW {} AS SELECT * FROM read_parquet({})", sqltext::ident(&t.name), sqltext::path(&data)));
        }
        let at = script.typed(&format!("SELECT * FROM (\n{body}\n) LIMIT {}", max_rows.saturating_add(1)));
        let names: Vec<String> = tables.iter().map(|t| t.name.clone()).collect();
        let out = engine.run(&layout.datos, script, cancel, timeout).await.map_err(|e| {
            let e = translate(e, &names, "The query");
            if e.code == "unknown_input" {
                crate::error::Error::new("unknown_table", e.message.replace("which is not one of its inputs", "which is not a published table of the project"))
            } else {
                e
            }
        })?;
        let rows = crate::engine::typed(&out, at)?;
        let named: Vec<String> = sqltext::identifiers(body);
        let used: Vec<&crate::types::Manifest> = tables.iter().filter(|t| named.contains(&t.name)).collect();
        Ok(ProjectReading { rows, tables: used.iter().map(|t| t.name.clone()).collect(), quality: used.iter().map(|t| t.quality).min() })
    }

    /// Published tables with their columns, types and descriptions.
    pub fn project_schema(&self, project: &Path) -> Vec<TableSchema> {
        prep::published(&Layout::new(project))
            .into_iter()
            .map(|m| TableSchema {
                name: m.name,
                title: m.title,
                description: m.description,
                quality: m.quality,
                columns: m.columns.into_iter().map(|c| SchemaColumn { name: c.name, kind: c.kind, description: c.description }).collect(),
            })
            .collect()
    }
}

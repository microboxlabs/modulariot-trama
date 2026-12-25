//! Tables, views and columns of a SQL connection, read from the engine's
//! catalog with the same read-only rules as a run.

use crate::sql::{Catalog, CatalogRow};
use serde::Serialize;
use std::time::Duration;

pub const MAX_TABLES: usize = 2_000;
pub const MAX_SCHEMA_COLUMNS: usize = 50_000;
pub const SCHEMA_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Clone, Copy, Debug)]
pub struct Caps {
    pub tables: usize,
    pub columns: usize,
}

impl Default for Caps {
    fn default() -> Self {
        Self { tables: MAX_TABLES, columns: MAX_SCHEMA_COLUMNS }
    }
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Schema {
    pub read_at: String,
    pub truncated: bool,
    pub default_schema: Option<String>,
    pub schemas: Vec<Namespace>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Namespace {
    pub name: String,
    pub tables: Vec<Table>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Table {
    pub name: String,
    pub kind: String,
    pub columns: Vec<Column>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Column {
    pub name: String,
    #[serde(rename = "type")]
    pub ty: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

impl Schema {
    pub fn table_count(&self) -> usize {
        self.schemas.iter().map(|s| s.tables.len()).sum()
    }

    pub fn column_count(&self) -> usize {
        self.schemas.iter().flat_map(|s| &s.tables).map(|t| t.columns.len()).sum()
    }
}

/// Entity sets, objects or models of an HTTP connection grouped as tables within `caps`.
pub(crate) struct Builder {
    caps: Caps,
    schema: Schema,
    columns: usize,
}

impl Builder {
    pub fn new(caps: Caps, default_schema: Option<String>) -> Self {
        Self { caps, schema: Schema { read_at: crate::now(), truncated: false, default_schema, schemas: Vec::new() }, columns: 0 }
    }

    /// False when `table` does not fit the caps: it is left out and the schema is marked truncated.
    pub fn add(&mut self, namespace: &str, table: Table) -> bool {
        if self.schema.table_count() >= self.caps.tables || self.columns + table.columns.len() > self.caps.columns {
            self.schema.truncated = true;
            return false;
        }
        self.columns += table.columns.len();
        match self.schema.schemas.iter_mut().find(|n| n.name == namespace) {
            Some(ns) => ns.tables.push(table),
            None => self.schema.schemas.push(Namespace { name: namespace.to_string(), tables: vec![table] }),
        }
        true
    }

    pub fn truncate(&mut self) {
        self.schema.truncated = true;
    }

    pub fn finish(self) -> Schema {
        self.schema
    }
}

/// Rows to ask the catalog for: one more than the cap, so a cut shows.
pub(crate) fn rows_wanted(caps: Caps) -> usize {
    caps.columns.saturating_add(caps.tables).saturating_add(1)
}

fn same_table(a: &CatalogRow, b: &CatalogRow) -> bool {
    a.schema == b.schema && a.table == b.table
}

/// Groups catalog rows (ordered by schema, table, column position) within `caps`.
/// A table cut by the row limit is left out whole.
pub(crate) fn build(catalog: Catalog, caps: Caps) -> Schema {
    let Catalog { default_schema, mut rows, truncated } = catalog;
    let mut truncated = truncated;
    if rows.len() >= rows_wanted(caps) {
        truncated = true;
        let last = rows.pop();
        if let Some(last) = last {
            while rows.last().is_some_and(|r| same_table(r, &last)) && rows.first().is_some_and(|r| !same_table(r, &last)) {
                rows.pop();
            }
        }
    }
    let mut schemas: Vec<Namespace> = Vec::new();
    let (mut tables, mut columns) = (0usize, 0usize);
    for row in rows {
        let new_table = schemas.last().and_then(|s| s.tables.last()).is_none_or(|t| t.name != row.table)
            || schemas.last().is_none_or(|s| s.name != row.schema);
        if new_table {
            if tables >= caps.tables {
                truncated = true;
                break;
            }
            tables += 1;
            if schemas.last().is_none_or(|s| s.name != row.schema) {
                schemas.push(Namespace { name: row.schema.clone(), tables: Vec::new() });
            }
            let ns = schemas.last_mut().expect("pushed above");
            ns.tables.push(Table { name: row.table.clone(), kind: row.kind.clone(), columns: Vec::new(), description: None });
        }
        let Some(name) = row.column else { continue };
        if columns >= caps.columns {
            truncated = true;
            break;
        }
        columns += 1;
        let table = schemas.last_mut().and_then(|s| s.tables.last_mut()).expect("added above");
        table.columns.push(Column { name, ty: row.ty.unwrap_or_default(), description: None });
    }
    Schema { read_at: crate::now(), truncated, default_schema, schemas }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql::sqlite_catalog;

    fn temp_db(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("trama-schema-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("data.db");
        let c = rusqlite::Connection::open(&path).unwrap();
        c.execute_batch(
            "CREATE TABLE lecturas (ts TEXT, valor REAL, sala TEXT);
             CREATE TABLE \"MiotSymptoms\" (id INTEGER PRIMARY KEY, \"Treatment\" VARCHAR(64));
             CREATE VIEW ultimas AS SELECT ts, valor FROM lecturas;
             CREATE INDEX lecturas_ts ON lecturas (ts);",
        )
        .unwrap();
        path
    }

    async fn read(path: &std::path::Path, caps: Caps) -> Schema {
        build(sqlite_catalog(path.to_str().unwrap(), rows_wanted(caps), SCHEMA_TIMEOUT).await.unwrap(), caps)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn sqlite_lists_tables_views_and_columns() {
        let path = temp_db("all");
        let s = read(&path, Caps::default()).await;
        assert!(!s.truncated);
        assert_eq!(s.default_schema.as_deref(), Some("main"));
        assert_eq!(s.schemas.len(), 1);
        let tables: Vec<(&str, &str, usize)> = s.schemas[0].tables.iter().map(|t| (t.name.as_str(), t.kind.as_str(), t.columns.len())).collect();
        assert_eq!(tables, vec![("MiotSymptoms", "table", 2), ("lecturas", "table", 3), ("ultimas", "view", 2)]);
        let miot = &s.schemas[0].tables[0];
        assert_eq!(miot.columns[1], Column { name: "Treatment".into(), ty: "VARCHAR(64)".into(), description: None });
        let json = serde_json::to_value(&s).unwrap();
        assert_eq!(json["schemas"][0]["tables"][0]["columns"][0], serde_json::json!({ "name": "id", "type": "INTEGER" }));
        assert!(json["readAt"].is_string() && json["defaultSchema"] == "main");
        let c = rusqlite::Connection::open(&path).unwrap();
        assert_eq!(c.query_row("SELECT count(*) FROM sqlite_schema", [], |r| r.get::<_, i64>(0)).unwrap(), 4);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn sqlite_schema_stops_at_the_caps() {
        let path = temp_db("caps");
        let few_tables = read(&path, Caps { tables: 2, columns: 100 }).await;
        assert!(few_tables.truncated);
        assert_eq!(few_tables.table_count(), 2);
        let few_columns = read(&path, Caps { tables: 100, columns: 3 }).await;
        assert!(few_columns.truncated);
        assert!(few_columns.column_count() <= 3, "{few_columns:?}");
        assert!(few_columns.schemas[0].tables.iter().all(|t| t.name != "ultimas"));
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn sqlite_schema_reads_through_a_read_only_connection() {
        let path = temp_db("ro");
        let conn = crate::sql::sqlite_open(path.to_str().unwrap()).unwrap();
        assert!(conn.execute_batch("CREATE TABLE x (a)").is_err());
        assert!(conn.execute("INSERT INTO lecturas VALUES ('a', 1, 'b')", []).is_err());
        drop(conn);
        assert!(sqlite_catalog("/nonexistent/x.db", 10, SCHEMA_TIMEOUT).await.is_err());
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}

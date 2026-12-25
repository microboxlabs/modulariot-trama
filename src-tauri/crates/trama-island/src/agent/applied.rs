//! The plan in force: the plan, its sealed connections opened and put in a store with the
//! connections of the install file, and the board server.

use crate::install::Local;
use crate::plan::{Plan, Sealed};
use crate::run::Failure;
use crate::runner::{MAX_CONNECTIONS, PROJECT, PROJECT_TYPE};
use crate::seal::{self, BoardServer};
use crate::source::{Connections, Spec};
use serde::Serialize;
use std::collections::BTreeMap;
use std::sync::Arc;
use trama_board::live::runner::Served;

/// Queries the store runs at once: the board server's and the runs' exports.
const STORE_RUNS: usize = 64;

/// One connection of `effective.json`.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Entry {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    /// `plan` or `install`.
    pub source: &'static str,
    pub host: Option<String>,
    pub usable: bool,
}

pub struct Applied {
    pub plan: Plan,
    /// Empty until the platform sends a remote config.
    pub hash: Vec<u8>,
    pub entries: Vec<Entry>,
    /// Connections of the plan or the install file that cannot be used, and why.
    pub unusable: BTreeMap<String, String>,
    pub connections: Arc<Connections>,
    pub board: Option<Result<BoardServer, String>>,
}

impl Applied {
    /// A sealed connection comes before an install connection of the same name.
    pub fn new(plan: Plan, hash: Vec<u8>, sealed: &Sealed, key: &crypto_box::SecretKey, local: &[Local]) -> Result<Applied, String> {
        let connections = Connections::new(STORE_RUNS)?;
        let mut entries = Vec::new();
        let mut unusable = BTreeMap::new();
        let mut put = |name: &str, kind: &str, source: &'static str, spec: Result<Spec, String>| {
            let host = spec.as_ref().ok().and_then(Spec::host);
            let added = spec.and_then(|s| connections.add(&s));
            if let Err(why) = &added {
                unusable.insert(name.to_string(), why.clone());
            }
            entries.push(Entry { name: name.into(), kind: kind.into(), source, host, usable: added.is_ok() });
        };
        for c in &sealed.connections {
            put(&c.name, &c.kind, "plan", seal::connection(key, &c.name, &c.kind, &c.sealed));
        }
        for l in local.iter().filter(|l| !sealed.connections.iter().any(|c| c.name == l.name)) {
            put(&l.name, &l.kind, "install", l.spec.clone());
        }
        let board = sealed.board_server.as_ref().map(|b| seal::board_server(key, &b.runner_id, &b.sealed));
        Ok(Applied { plan, hash, entries, unusable, connections: Arc::new(connections), board })
    }

    /// Why a run bound to these connections cannot start.
    pub fn check(&self, bindings: &BTreeMap<String, String>) -> Result<(), Failure> {
        for (role, name) in bindings {
            if let Some(why) = self.unusable.get(name) {
                return Err(Failure::new("connection_unreadable", "connection", format!("La conexión {name} (rol {role}) no se puede usar: {why}")));
            }
            if !self.connections.has(name) {
                return Err(Failure::new("connection_not_enabled", "connection", format!("La conexión {name} (rol {role}) no está en el plan ni en el archivo de instalación")));
            }
        }
        Ok(())
    }

    /// What the runner declares: `proyecto` when the plan serves its tables, then the
    /// connections that read rows; at most 50.
    pub fn served(&self) -> Vec<Served> {
        let mut served = Vec::new();
        if self.plan.serve_tables {
            served.push(Served { id: PROJECT.into(), kind: PROJECT_TYPE.into() });
        }
        served.extend(self.connections.served().into_iter().filter(|s| s.id != PROJECT));
        served.truncate(MAX_CONNECTIONS);
        served
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::plan::{SealedBoardServer, SealedConnection};
    use crate::seal::tests::seal;
    use serde_json::json;

    pub(crate) fn sealed(key: &crypto_box::SecretKey) -> Sealed {
        let connection = |name: &str, kind: &str, plaintext: serde_json::Value| SealedConnection { name: name.into(), kind: kind.into(), sealed: seal(key, &plaintext) };
        Sealed {
            format: 1,
            connections: vec![
                connection("bodega", "SQLITE", json!({ "format": 1, "name": "bodega", "type": "SQLITE", "target": "/datos/bodega.db", "settings": { "path": "/datos/bodega.db" }, "credential": null })),
                connection("crm", "SALESFORCE", json!({ "format": 1, "name": "otro", "type": "SALESFORCE" })),
                SealedConnection { name: "erp".into(), kind: "POSTGRESQL".into(), sealed: "bm8gYWJyZQ==".into() },
            ],
            board_server: Some(SealedBoardServer { runner_id: "r1".into(), sealed: seal(key, &json!({ "format": 1, "kind": "board-server", "url": "https://trama.example.com", "token": "r1.s3cret" })) }),
        }
    }

    #[test]
    fn envelopes_that_do_not_open_leave_their_connection_unusable() {
        let key = crypto_box::SecretKey::from([7; 32]);
        let local = vec![
            Local { name: "erp".into(), kind: "POSTGRESQL".into(), spec: Err("no se usa".into()) },
            Local { name: "archivo".into(), kind: "SQLITE".into(), spec: Ok(Spec { name: "archivo".into(), kind: "SQLITE".into(), target: None, settings: Some(json!({ "path": "/datos/archivo.db" })), credential: None }) },
            Local { name: "ventas".into(), kind: "POSTGRESQL".into(), spec: Err("Falta la variable de entorno VENTAS_PASSWORD".into()) },
        ];
        let plan = Plan { serve_tables: true, ..Plan::default() };
        let a = Applied::new(plan, vec![1], &sealed(&key), &key, &local).unwrap();
        let usable: Vec<(&str, &str, bool)> = a.entries.iter().map(|e| (e.name.as_str(), e.source, e.usable)).collect();
        assert_eq!(usable, [("bodega", "plan", true), ("crm", "plan", false), ("erp", "plan", false), ("archivo", "install", true), ("ventas", "install", false)]);
        assert!(a.unusable["crm"].contains("otra conexión"));
        assert_eq!(a.board, Some(Ok(BoardServer { url: "https://trama.example.com".into(), token: "r1.s3cret".into() })));

        let bind = |name: &str| BTreeMap::from([("rol".to_string(), name.to_string())]);
        assert_eq!(a.check(&bind("bodega")), Ok(()));
        assert_eq!(a.check(&bind("archivo")), Ok(()));
        assert_eq!(a.check(&bind("erp")).unwrap_err().code, "connection_unreadable");
        assert_eq!(a.check(&bind("ventas")).unwrap_err().code, "connection_unreadable");
        assert_eq!(a.check(&bind("nada")).unwrap_err().code, "connection_not_enabled");
        let ids: Vec<String> = a.served().into_iter().map(|s| format!("{}:{}", s.id, s.kind)).collect();
        assert_eq!(ids, ["proyecto:PROJECT", "archivo:SQLITE", "bodega:SQLITE"]);
    }
}

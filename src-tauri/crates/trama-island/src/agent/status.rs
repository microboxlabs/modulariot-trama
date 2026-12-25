//! What the island reports over OpAMP: `effective.json`, its health and the status of the last
//! remote config.

use super::applied::Applied;
use crate::opamp::proto::{ComponentHealth, RemoteConfigStatus, RemoteConfigStatuses};
use crate::schedule::Agenda;
use serde_json::json;
use std::collections::HashMap;

/// The board server's stream.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Board {
    None,
    Connected,
    /// Why it is not connected.
    Disconnected(String),
}

/// The last remote config the platform sent and what happened with it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Remote {
    pub hash: Vec<u8>,
    pub status: RemoteConfigStatuses,
    /// Spanish, without data values.
    pub error: String,
}

impl Remote {
    pub fn proto(&self) -> RemoteConfigStatus {
        RemoteConfigStatus { last_remote_config_hash: self.hash.clone(), status: self.status as i32, error_message: self.error.clone() }
    }
}

pub fn effective(applied: &Applied, tables: &[String], board: &Board) -> Vec<u8> {
    let recipes: Vec<_> = applied.plan.recipes.iter().map(|e| json!({ "recipe": e.recipe, "schedule": e.schedule_json })).collect();
    let board = match (&applied.board, board) {
        (None, _) => "none",
        (Some(Ok(_)), Board::Connected) => "connected",
        _ => "disconnected",
    };
    let doc = json!({
        "format": 1,
        "plan": applied.plan.number,
        "connections": applied.entries,
        "recipes": recipes,
        "tables": tables,
        "serveTables": applied.plan.serve_tables,
        "boardServer": board,
    });
    serde_json::to_vec(&doc).unwrap_or_default()
}

fn component(healthy: bool, last_error: String, started: u64) -> ComponentHealth {
    ComponentHealth { healthy, last_error, status: if healthy { "ok" } else { "error" }.into(), start_time_unix_nano: started, ..Default::default() }
}

/// Health without `status_time_unix_nano`, which the sender sets when it changes.
pub fn health(remote: &Remote, applied: &Applied, agenda: &Agenda, board: &Board, started: u64) -> ComponentHealth {
    let failed: Vec<String> = applied
        .plan
        .recipes
        .iter()
        .filter_map(|e| agenda.recipes.get(&e.recipe)?.last_result.as_deref().filter(|r| *r != "ok").map(|code| format!("{}: {code}", e.recipe)))
        .collect();
    let mut map = HashMap::from([("recetas".to_string(), component(failed.is_empty(), failed.join("; "), started))]);
    if let Some(configured) = &applied.board {
        let (healthy, why) = match (configured, board) {
            (Err(why), _) => (false, why.clone()),
            (Ok(_), Board::Connected) => (true, String::new()),
            (Ok(_), Board::Disconnected(why)) => (false, why.clone()),
            (Ok(_), Board::None) => (false, String::new()),
        };
        map.insert("pizarras".into(), component(healthy, why, started));
    }
    let applied_ok = remote.status != RemoteConfigStatuses::Failed;
    let mut top = component(applied_ok, if applied_ok { String::new() } else { remote.error.clone() }, started);
    top.component_health_map = map;
    top
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::install::Local;
    use crate::plan::Plan;
    use crate::schedule::RecipeState;
    use crate::source::Spec;
    use serde_json::{json, Value};

    fn plan() -> Plan {
        let body = json!({
            "format": 1, "number": 3,
            "recipes": [
                { "recipe": "ventas", "connections": { "bodega": "bodega" }, "schedule": { "every": "6h" } },
                { "recipe": "cobros", "schedule": { "at": ["06:00"], "timeZone": "America/Santiago" } },
                { "recipe": "stock", "schedule": null }
            ],
            "serveTables": true
        });
        Plan::parse(&serde_json::to_vec(&body).unwrap()).unwrap()
    }

    fn applied() -> Applied {
        let key = crypto_box::SecretKey::from([7; 32]);
        let local = vec![Local { name: "erp".into(), kind: "POSTGRESQL".into(), spec: Ok(Spec { name: "erp".into(), kind: "POSTGRESQL".into(), target: None, settings: Some(json!({ "host": "db.local", "port": 5432, "database": "ventas" })), credential: None }) }];
        Applied::new(plan(), vec![9; 32], &crate::agent::applied::tests::sealed(&key), &key, &local).unwrap()
    }

    #[test]
    fn effective_json_lists_the_connections_recipes_and_tables() {
        let a = applied();
        let doc: Value = serde_json::from_slice(&effective(&a, &["isla_stock".into()], &Board::Connected)).unwrap();
        assert_eq!(
            doc,
            json!({
                "format": 1, "plan": 3,
                "connections": [
                    { "name": "bodega", "type": "SQLITE", "source": "plan", "host": null, "usable": true },
                    { "name": "crm", "type": "SALESFORCE", "source": "plan", "host": null, "usable": false },
                    { "name": "erp", "type": "POSTGRESQL", "source": "plan", "host": null, "usable": false }
                ],
                "recipes": [
                    { "recipe": "ventas", "schedule": { "every": "6h" } },
                    { "recipe": "cobros", "schedule": { "at": ["06:00"], "timeZone": "America/Santiago" } },
                    { "recipe": "stock", "schedule": null }
                ],
                "tables": ["isla_stock"], "serveTables": true, "boardServer": "connected"
            })
        );
        let down: Value = serde_json::from_slice(&effective(&a, &[], &Board::Disconnected("x".into()))).unwrap();
        assert_eq!(down["boardServer"], "disconnected");
        let none = Applied::new(Plan::default(), vec![], &Default::default(), &crypto_box::SecretKey::from([7; 32]), &[]).unwrap();
        let empty: Value = serde_json::from_slice(&effective(&none, &[], &Board::None)).unwrap();
        assert_eq!(empty, json!({ "format": 1, "plan": 0, "connections": [], "recipes": [], "tables": [], "serveTables": false, "boardServer": "none" }));
    }

    #[test]
    fn health_follows_the_last_plan_the_last_runs_and_the_board_stream() {
        let a = applied();
        let mut agenda = Agenda::default();
        let ok = Remote { hash: vec![9; 32], status: RemoteConfigStatuses::Applied, error: String::new() };
        let h = health(&ok, &a, &agenda, &Board::Connected, 5);
        assert!(h.healthy && h.component_health_map["recetas"].healthy && h.component_health_map["pizarras"].healthy);
        assert_eq!(h.start_time_unix_nano, 5);

        agenda.recipes.insert("ventas".into(), RecipeState { last_result: Some("source_failed".into()), ..Default::default() });
        agenda.recipes.insert("stock".into(), RecipeState { last_result: Some("ok".into()), ..Default::default() });
        agenda.recipes.insert("vieja".into(), RecipeState { last_result: Some("timeout".into()), ..Default::default() });
        let failed = Remote { status: RemoteConfigStatuses::Failed, error: "limits.runSeconds va de 60 a 21600".into(), ..ok.clone() };
        let h = health(&failed, &a, &agenda, &Board::Disconnected("El servidor de pizarras respondió 503".into()), 5);
        assert!(!h.healthy);
        assert_eq!(h.last_error, "limits.runSeconds va de 60 a 21600");
        let recetas = &h.component_health_map["recetas"];
        assert_eq!((recetas.healthy, recetas.last_error.as_str()), (false, "ventas: source_failed"));
        assert_eq!(h.component_health_map["pizarras"].last_error, "El servidor de pizarras respondió 503");

        let none = Applied::new(Plan::default(), vec![], &Default::default(), &crypto_box::SecretKey::from([7; 32]), &[]).unwrap();
        assert!(!health(&ok, &none, &agenda, &Board::None, 5).component_health_map.contains_key("pizarras"));
    }
}

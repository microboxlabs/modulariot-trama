//! `trama demo-connections <file>`: adds the connections of a JSON file, with their credentials, to this computer.
//! Debug builds only; the file in `mocks/` points at the local simulators.

use crate::dashboard::client::Actor;
use crate::dashboard::connections::{self, SaveInput};
use crate::dashboard::Local;

pub fn run(path: Option<&str>) -> i32 {
    match add(path) {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}

fn add(path: Option<&str>) -> Result<(), String> {
    let path = path.ok_or("uso: trama demo-connections <archivo.json>")?;
    let text = std::fs::read_to_string(path).map_err(|e| format!("{path}: {e}"))?;
    let inputs: Vec<SaveInput> = serde_json::from_str(&text).map_err(|e| format!("{path}: {e}"))?;
    let local = Local::default();
    let client = local.client()?;
    let guard = local.guard();
    let existing = connections::list(&client).map_err(|e| e.message)?;
    for input in inputs {
        if let Some(found) = existing.iter().find(|c| c.datasource.name == input.name) {
            println!("ya existe: {} ({})", found.datasource.name, found.datasource.id);
            continue;
        }
        let saved = connections::save(&client, &guard, input, &Actor::person()).map_err(|e| e.message)?;
        println!("creada: {} ({})", saved.datasource.name, saved.datasource.id);
    }
    Ok(())
}

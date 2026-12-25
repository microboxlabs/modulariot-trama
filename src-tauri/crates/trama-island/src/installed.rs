//! A recipe the desktop app installed in the project keeps its board and node ids, so the
//! island republishes the same tables from the same board.

use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;
use trama_prep::Recipe;

const INSTALLED: &str = "recetas.json";
const PREP_KINDS: &[&str] = &["source", "step", "table"];

/// The preparation board of `recipe` in `recetas.json` and its prep node ids by name.
pub fn ids(project: &Path, recipe: &str) -> Option<(String, HashMap<String, String>)> {
    let installed: Value = serde_json::from_str(&std::fs::read_to_string(project.join(INSTALLED)).ok()?).ok()?;
    let entry = installed.get("installed")?.as_array()?.iter().find(|e| e.get("recipeId").and_then(Value::as_str) == Some(recipe))?;
    let board = entry.get("prepBoardId")?.as_str()?.to_string();
    let doc: Value = std::fs::read_to_string(project.join("pizarras").join(format!("{board}.trama"))).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    let names = doc
        .get("nodes")
        .and_then(Value::as_object)
        .map(|nodes| {
            nodes
                .iter()
                .filter(|(_, n)| n.get("kind").and_then(Value::as_str).is_some_and(|k| PREP_KINDS.contains(&k)))
                .filter_map(|(id, n)| Some((n.get("spec")?.get("name")?.as_str()?.to_string(), id.clone())))
                .collect()
        })
        .unwrap_or_default();
    Some((board, names))
}

/// Moves `recipe` to `board`; a node whose name is in `names` takes that id.
pub fn apply(recipe: &mut Recipe, board: String, names: &HashMap<String, String>) {
    let ids: HashMap<String, String> = recipe.nodes.iter().map(|n| (n.id.clone(), names.get(&n.name).cloned().unwrap_or_else(|| n.id.clone()))).collect();
    recipe.board = board;
    for n in &mut recipe.nodes {
        n.id = ids[&n.id].clone();
        for i in &mut n.inputs {
            if let Some(id) = ids.get(i) {
                *i = id.clone();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_installed_recipe_keeps_the_ids_of_its_board() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        assert!(ids(p, "isla-demo").is_none());
        std::fs::write(p.join(INSTALLED), json!({ "format": 1, "installed": [{ "recipeId": "isla-demo", "prepBoardId": "b_1" }] }).to_string()).unwrap();
        std::fs::create_dir_all(p.join("pizarras")).unwrap();
        let doc = json!({ "nodes": {
            "nd_a": { "kind": "source", "spec": { "name": "stock_bodega" } },
            "nd_b": { "kind": "step", "spec": { "name": "stock_con_minimo" } },
            "nd_q": { "kind": "query", "spec": { "name": "stock_bodega" } }
        } });
        std::fs::write(p.join("pizarras/b_1.trama"), doc.to_string()).unwrap();
        let (board, names) = ids(p, "isla-demo").unwrap();
        assert_eq!(board, "b_1");
        assert_eq!(names.len(), 2);
        let node = |id: &str, name: &str, inputs: &[&str]| {
            json!({ "id": id, "kind": "step", "name": name, "inputs": inputs, "spec": { "name": name, "title": "t", "technique": "clean", "says": "s", "language": "sql", "code": "select 1" } })
        };
        let mut recipe: Recipe = serde_json::from_value(json!({
            "version": 1,
            "board": "receta-isla-demo",
            "nodes": [node("n_stock_bodega", "stock_bodega", &[]), node("n_stock_con_minimo", "stock_con_minimo", &["n_stock_bodega"]), node("n_otro", "otro", &["n_stock_con_minimo"])]
        }))
        .unwrap();
        apply(&mut recipe, board, &names);
        assert_eq!(recipe.board, "b_1");
        let got: Vec<(&str, Vec<&str>)> = recipe.nodes.iter().map(|n| (n.id.as_str(), n.inputs.iter().map(String::as_str).collect())).collect();
        assert_eq!(got, [("nd_a", vec![]), ("nd_b", vec!["nd_a"]), ("n_otro", vec!["nd_b"])]);
    }
}

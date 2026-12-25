use super::*;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use trama_prep::recipe::{Origin, Spec};

const FIXTURE: &str = "cobranza-demo";

fn fixtures_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures")
}

fn fixture() -> Package {
    Package::load(&fixtures_dir().join(FIXTURE)).unwrap()
}

fn files() -> BTreeMap<String, String> {
    fixture().paths().map(|p| (p.to_string(), fixture().file(p).unwrap().to_string())).collect()
}

fn edit_manifest(files: &mut BTreeMap<String, String>, edit: impl FnOnce(&mut Value)) {
    let mut v: Value = serde_json::from_str(&files["receta.json"]).unwrap();
    edit(&mut v);
    files.insert("receta.json".into(), serde_json::to_string_pretty(&v).unwrap());
}

fn edit_file(files: &mut BTreeMap<String, String>, path: &str, from: &str, to: &str) {
    let text = files[path].clone();
    assert!(text.contains(from), "{path} holds no {from:?}");
    files.insert(path.into(), text.replacen(from, to, 1));
}

fn bindings() -> Bindings {
    let connections = [("erp", "sap-1"), ("crm", "sf-1"), ("contabilidad", "odoo-1")].map(|(r, c)| (r.to_string(), c.to_string())).into();
    let parameters = [("desde", json!("2026-03-01")), ("excluir", json!("O'Neil \\ Sur"))].map(|(n, v)| (n.to_string(), v)).into();
    Bindings { connections, parameters }
}

fn listed(problems: &[Problem]) -> String {
    problems.iter().map(|p| format!("\n  {p}")).collect()
}

fn all_fixtures() -> Vec<Package> {
    let mut dirs: Vec<PathBuf> = std::fs::read_dir(fixtures_dir()).unwrap().flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
    dirs.sort();
    dirs.iter().map(|d| Package::load(d).unwrap_or_else(|e| panic!("{}:{}", d.display(), listed(&e)))).collect()
}

#[test]
fn the_embedded_catalog_and_the_fixtures_validate() {
    assert!(problems().is_empty(), "embedded recipes:{}", listed(problems()));
    let mut all: Vec<Package> = catalog().to_vec();
    for p in all_fixtures() {
        if let Err(found) = p.validate() {
            panic!("fixture {}:{}", p.id(), listed(&found));
        }
        all.push(p);
    }
    let found = check_catalog(&all);
    assert!(found.is_empty(), "catalog:{}", listed(&found));
    for p in catalog() {
        assert_eq!(package(p.id()).map(Package::id), Some(p.id()));
        assert!(!p.leeme().is_empty());
        p.expected().unwrap();
    }
}

#[test]
fn prep_recipe_binds_connections_and_parameters() {
    let r = fixture().prep_recipe(&bindings()).unwrap();
    let problems = r.problems(&[]);
    assert!(problems.is_empty(), "{problems:?}");
    assert_eq!(r.board, "receta-cobranza-demo");
    let names: Vec<&str> = r.nodes.iter().map(|n| n.name.as_str()).collect();
    assert_eq!(
        names,
        ["pedidos_sap", "cuentas_crm", "facturas_odoo", "metas_region", "pedidos_limpios", "pedidos_cruzados", "ventas_region", "cob_pedidos", "cob_ventas_region"]
    );
    let sap = &r.queries["q_pedidos_sap"];
    assert_eq!(sap.connection_id, "sap-1");
    assert!(sap.text.ends_with("CreationDate ge datetime'2026-03-01T00:00:00'"), "{}", sap.text);
    assert!(r.queries["q_cuentas_crm"].text.ends_with("!= 'O\\'Neil \\\\ Sur'"), "{}", r.queries["q_cuentas_crm"].text);
    let odoo: Value = serde_json::from_str(&r.queries["q_facturas_odoo"].text).unwrap();
    assert_eq!(odoo["domain"][1], json!(["invoice_date", ">=", "2026-03-01"]));
    assert!(!r.queries.contains_key("q_metas_region"));
    let node = |name: &str| r.nodes.iter().find(|n| n.name == name).unwrap();
    let Spec::Source(metas) = &node("metas_region").spec else { panic!("metas_region is a source") };
    assert!(matches!(metas.origin, Origin::File { .. }));
    assert_eq!(metas.example.as_ref().map(|e| e.rows.len()), Some(2));
    let Spec::Source(pedidos) = &node("pedidos_sap").spec else { panic!("pedidos_sap is a source") };
    assert_eq!(pedidos.origin, Origin::Query { query_id: Some("q_pedidos_sap".into()) });
    assert_eq!(pedidos.expects.as_ref().map(|e| e.columns.len()), Some(4));
    let Spec::Step(limpios) = &node("pedidos_limpios").spec else { panic!("pedidos_limpios is a step") };
    assert!(limpios.code.ends_with(">= 0"), "{}", limpios.code);
    assert_eq!(node("pedidos_cruzados").inputs, ["n_pedidos_limpios", "n_cuentas_crm", "n_facturas_odoo"]);
    assert_eq!(node("cob_pedidos").inputs, ["n_pedidos_cruzados"]);
    let back: trama_prep::Recipe = serde_json::from_str(&serde_json::to_string(&r).unwrap()).unwrap();
    assert_eq!(serde_json::to_value(&back).unwrap(), serde_json::to_value(&r).unwrap());
}

#[test]
fn expansion_is_deterministic() {
    let expand = |p: &Package| {
        let b = bindings();
        json!({
            "recipe": p.prep_recipe(&b).unwrap(),
            "prep": p.prep_board(&b).unwrap(),
            "boards": p.boards(&b).unwrap(),
            "controls": p.controls_board(),
        })
        .to_string()
    };
    let first = expand(&fixture());
    assert_eq!(first, expand(&fixture()));
    assert_eq!(first, expand(&Package::from_files(FIXTURE, files()).unwrap()));
}

fn op_refs(ops: &[Value], op: &str) -> Vec<Value> {
    ops.iter().filter(|o| o["op"] == op).cloned().collect()
}

#[test]
fn the_prep_board_lays_out_stages_left_to_right() {
    let board = fixture().prep_board(&bindings()).unwrap();
    assert_eq!(board.title, "Preparación · Pedidos, facturas y metas por región");
    let queries = op_refs(&board.ops, "add_query");
    let kinds: Vec<(&str, &str)> = queries.iter().map(|q| (q["kind"].as_str().unwrap(), q["connectionId"].as_str().unwrap())).collect();
    assert_eq!(kinds, [("ODATA", "sap-1"), ("SOQL", "sf-1"), ("ODOO", "odoo-1")]);
    assert!(queries.iter().all(|q| q["everySeconds"] == QUERY_EVERY_S && q["title"].is_string()));
    let size = |kind: &str| match kind {
        "query" => (280, 56),
        "source" => (300, 104),
        "step" => (320, 132),
        _ => (300, 150),
    };
    let nodes: HashMap<String, (i64, i64, i64, i64)> = op_refs(&board.ops, "add_node")
        .iter()
        .map(|n| {
            let (w, h) = size(n["kind"].as_str().unwrap());
            (n["ref"].as_str().unwrap().to_string(), (n["x"].as_i64().unwrap(), n["y"].as_i64().unwrap(), w, h))
        })
        .collect();
    let x = |r: &str| nodes[r].0;
    let row = |r: &str| (nodes[r].1 + nodes[r].3 / 2) / 190;
    assert_eq!([x("nq-0"), x("pedidos_sap"), x("pedidos_limpios"), x("pedidos_cruzados"), x("cob_pedidos"), x("cob_ventas_region")], [0, 420, 840, 1260, 1680, 2100]);
    assert_eq!([x("metas_region"), x("ventas_region")], [420, 1680]);
    assert_eq!([row("nq-0"), row("pedidos_sap"), row("pedidos_limpios")], [0, 0, 0]);
    assert_eq!([row("cuentas_crm"), row("facturas_odoo"), row("metas_region")], [1, 2, 3]);
    assert_eq!([row("pedidos_cruzados"), row("cob_pedidos"), row("ventas_region"), row("cob_ventas_region")], [3, 3, 4, 4]);
    assert!(!nodes.contains_key("nq-3"), "a file source has no query node");
    let all: Vec<_> = nodes.iter().collect();
    for (i, (a, ra)) in all.iter().enumerate() {
        for (b, rb) in &all[i + 1..] {
            let apart = ra.0 + ra.2 + 40 <= rb.0 || rb.0 + rb.2 + 40 <= ra.0 || ra.1 + ra.3 + 40 <= rb.1 || rb.1 + rb.3 + 40 <= ra.1;
            assert!(apart, "{a} and {b} are less than 40 px apart");
        }
    }
    let edges = op_refs(&board.ops, "add_edge");
    assert_eq!(edges.len(), 3 + 1 + 3 + 2 + 2);
    for e in &edges {
        assert!(x(e["from"].as_str().unwrap()) < x(e["to"].as_str().unwrap()), "{e}");
    }
    let step = op_refs(&board.ops, "add_node").into_iter().find(|n| n["ref"] == "pedidos_cruzados").unwrap();
    assert_eq!(step["spec"]["main"], "pedidos_limpios");
    assert_eq!(step["spec"]["language"], "sql");
    let file = op_refs(&board.ops, "add_node").into_iter().find(|n| n["ref"] == "metas_region").unwrap();
    assert_eq!(file["spec"]["origin"], json!({ "type": "file" }));
    assert_eq!(file["spec"]["example"]["rows"][0], json!(["Norte", 5000]));
    assert_eq!(file["spec"]["expects"]["columns"][1], json!({ "name": "meta", "type": "number" }));
}

#[test]
fn analysis_boards_take_the_parameters() {
    let boards = fixture().boards(&bindings()).unwrap();
    assert_eq!(boards.len(), 1);
    assert_eq!(boards[0].title, "Ventas por región desde 2026-03-01");
    assert!(boards[0].ops[0]["text"].as_str().unwrap().ends_with("desde el 2026-03-01."));
    assert!(boards[0].ops[1]["statement"].as_str().unwrap().contains("monto >= 0 order"));
}

#[test]
fn a_rule_bound_filled_from_a_parameter_is_a_number() {
    let tpl = template::BoardTemplate { title: "t".into(), ops: vec![json!({ "rules": [{ "min": null, "max": "-{{umbral}}", "state": "critico" }], "label": "-{{umbral}}" })] };
    let mut v = std::collections::BTreeMap::new();
    v.insert("umbral".to_string(), (crate::manifest::ParameterType::Number, "2".to_string()));
    let filled = template::fill(&tpl, &crate::params::Values(v));
    assert_eq!(filled.ops[0]["rules"][0]["max"], json!(-2.0));
    assert_eq!(filled.ops[0]["rules"][0]["min"], json!(null));
    assert_eq!(filled.ops[0]["label"], json!("-2"));
}

#[test]
fn the_controls_board_reads_each_control_on_proyecto() {
    let board = fixture().controls_board().unwrap();
    assert_eq!(board.title, "Controles · Pedidos, facturas y metas por región");
    let queries = op_refs(&board.ops, "add_query");
    assert_eq!(queries.len(), 2);
    assert!(queries.iter().all(|q| q["connectionId"] == "proyecto" && q["kind"] == "SQL"));
    assert_eq!(
        queries[0]["statement"],
        "select \"pedido\" as \"Pedido\", \"cliente\" as \"Cliente\", \"monto\" as \"Monto neto\" from (\nselect pedido, cliente, monto from cob_pedidos where factura is null\n)"
    );
    assert_eq!(queries[1]["statement"], "select region, monto, meta from cob_ventas_region where monto < meta");
    let views: Vec<Value> = op_refs(&board.ops, "add_node").into_iter().filter(|n| n["kind"] == "live").collect();
    let code = |column: &str| json!({ "column": column, "rules": [], "display": "code", "tone": false });
    assert_eq!(views[0]["view"], json!({ "kind": "table", "spec": { "label": "Pedidos sin factura", "key": "Pedido", "formats": [code("Pedido")] } }));
    assert_eq!(views[1]["view"], json!({ "kind": "table", "spec": { "label": "Regiones bajo la meta", "key": "region", "formats": [code("region")] } }));
    let notes: Vec<Value> = op_refs(&board.ops, "add_node").into_iter().filter(|n| n["kind"] == "note").collect();
    assert!(notes[0]["text"].as_str().unwrap().contains("[Crítico]{.red}"));
    assert!(notes[1]["text"].as_str().unwrap().contains("[Aviso]{.yellow}"));
    assert_eq!(op_refs(&board.ops, "add_edge").len(), 2);
    let mut f = files();
    edit_manifest(&mut f, |v| v["controls"][1]["key"] = json!(["region", "meta"]));
    let board = Package::from_files(FIXTURE, f).unwrap().controls_board().unwrap();
    let views: Vec<Value> = op_refs(&board.ops, "add_node").into_iter().filter(|n| n["kind"] == "live").collect();
    assert_eq!(views[1]["view"]["spec"], json!({ "label": "Regiones bajo la meta", "formats": [code("region"), code("meta")] }));
    let mut f = files();
    edit_manifest(&mut f, |v| v["controls"] = json!([]));
    assert_eq!(Package::from_files(FIXTURE, f).unwrap().controls_board(), None);
}

type Edit = Box<dyn Fn(&mut BTreeMap<String, String>)>;

fn manifest(edit: impl Fn(&mut Value) + 'static) -> Edit {
    Box::new(move |f| edit_manifest(f, &edit))
}

fn replace(path: &'static str, from: &'static str, to: &'static str) -> Edit {
    Box::new(move |f| edit_file(f, path, from, to))
}

#[test]
fn problems_name_the_file_and_the_field() {
    const M: &str = "receta.json";
    const B: &str = "pizarras/1-resumen.json";
    let cases: Vec<(Edit, &str, &str, &str)> = vec![
        (manifest(|v| v["steps"][1]["color"] = json!("rojo")), M, "steps[1]", "bad_manifest"),
        (manifest(|v| v["autor"] = json!("x")), M, "autor", "unknown_field"),
        (manifest(|v| v["id"] = json!("Cobranza")), M, "id", "bad_id"),
        (manifest(|v| v["steps"][1]["inputs"][0] = json!("pedidos_x")), M, "steps[1].inputs[0]", "unknown_input"),
        (manifest(|v| v["steps"][0]["inputs"] = json!(["pedidos_sap", "ventas_region"])), M, "steps", "cycle"),
        (manifest(|v| v["sources"][2]["statement"] = json!("account.move")), M, "sources[2].statement", "bad_statement"),
        (manifest(|v| v["sources"][1]["system"] = json!("ventas")), M, "sources[1].system", "unknown_role"),
        (manifest(|v| v["parameters"][0]["default"] = json!("01-03-2026")), M, "parameters[0].default", "bad_parameter"),
        (manifest(|v| v["tables"][0]["input"] = json!("cob_ventas_region")), M, "tables[0].input", "table_one_input"),
        (manifest(|v| v["controls"][0]["key"] = json!([])), M, "controls[0].key", "bad_key"),
        (manifest(|v| v["controls"][1]["sql"] = json!("select region from ventas_region")), M, "controls[1].sql", "not_a_table"),
        (manifest(|v| v["controls"][0]["message"] = json!("El pedido {pedido")), M, "controls[0].message", "bad_message"),
        (manifest(|v| v["controls"][0]["labels"]["monto"] = json!("")), M, "controls[0].labels.monto", "bad_label"),
        (manifest(|v| v["controls"][0]["labels"]["monto"] = json!(12)), M, "controls[0].labels.monto", "bad_label"),
        (manifest(|v| v["controls"][0]["labels"]["monto"] = json!("Cliente")), M, "controls[0].labels.monto", "duplicate_label"),
        (manifest(|v| drop(v["controls"][0]["labels"].as_object_mut().unwrap().remove("pedido"))), M, "controls[0].key[0]", "missing_label"),
        (manifest(|v| v["boards"] = json!(["pizarras/1-resumen.json", "pizarras/9-falta.json"])), M, "boards[1]", "missing_file"),
        (replace("pasos/ventas_region.sql", "from pedidos_cruzados v", "from pedidos_cruzados v, pedidos_sap s"), "pasos/ventas_region.sql", "", "unknown_input"),
        (replace("pasos/pedidos_limpios.sql", "{{minimo}}", "{{maximo}}"), "pasos/pedidos_limpios.sql", "", "unknown_parameter"),
        (replace("pasos/pedidos_limpios.sql", "select", "delete"), "pasos/pedidos_limpios.sql", "", "bad_sql"),
        (replace(B, "\"from\": \"nq-region\"", "\"from\": \"nq-otra\""), B, "ops[4].from", "unknown_node"),
        (replace(B, "\"connectionId\": \"proyecto\"", "\"connectionId\": \"sap-1\""), B, "ops[1].connectionId", "not_project"),
        (replace(B, "from cob_ventas_region", "from ventas_region"), B, "ops[1].statement", "not_a_table"),
        (replace(B, "\"op\": \"add_edge\"", "\"op\": \"remove_edge\""), B, "ops[4].op", "bad_op"),
        (replace(B, "\"kind\": \"bars\"", "\"kind\": \"barras\""), B, "ops[3].view.kind", "invalid_kind"),
        (replace(B, "{{desde}}.", "{{hasta}}."), B, "ops[0].text", "unknown_parameter"),
        (replace("pruebas/esperado.json", "\"cob_pedidos\"", "\"cob_otra\""), "pruebas/esperado.json", "tables.cob_otra", "unknown_table"),
        (Box::new(|f| drop(f.insert("pizarras/2-extra.json".into(), "{}".into()))), "pizarras/2-extra.json", "", "unlisted_board"),
        (Box::new(|f| drop(f.remove("LEEME.md"))), "LEEME.md", "", "missing_file"),
    ];
    for (edit, file, field, code) in cases {
        let mut f = files();
        edit(&mut f);
        let found = match Package::from_files(FIXTURE, f) {
            Ok(p) => p.validate().err().unwrap_or_default(),
            Err(e) => e,
        };
        assert!(found.iter().any(|p| p.file == file && p.field == field && p.code == code), "expected {file} {field} {code}, got:{}", listed(&found));
        assert!(found.iter().all(|p| p.recipe == FIXTURE || p.recipe == "Cobranza"));
    }
}

#[test]
fn two_recipes_cannot_publish_one_table_name() {
    let mut f = files();
    edit_manifest(&mut f, |v| v["id"] = json!("cobranza-copia"));
    let copy = Package::from_files("cobranza-copia", f).unwrap();
    copy.validate().unwrap();
    let found = check_catalog(&[fixture(), copy]);
    assert!(found.iter().any(|p| p.recipe == "cobranza-copia" && p.field == "tables[0].name" && p.code == "table_name_taken"), "{}", listed(&found));
}

#[test]
fn bindings_are_checked() {
    let p = fixture();
    let fails = |edit: &dyn Fn(&mut Bindings)| {
        let mut b = bindings();
        edit(&mut b);
        let e = p.prep_recipe(&b).unwrap_err();
        assert_eq!(p.prep_board(&b).unwrap_err(), e);
        (e.field, e.code)
    };
    let pair = |f: &str, c: &str| (f.to_string(), c.to_string());
    assert_eq!(fails(&|b| drop(b.connections.remove("crm"))), pair("connections.crm", "missing_connection"));
    assert_eq!(fails(&|b| drop(b.connections.insert("metas".into(), "x".into()))), pair("connections.metas", "file_role"));
    assert_eq!(fails(&|b| drop(b.connections.insert("bodega".into(), "x".into()))), pair("connections.bodega", "unknown_role"));
    assert_eq!(fails(&|b| drop(b.parameters.insert("hasta".into(), json!("2026-01-01")))), pair("parameters.hasta", "unknown_parameter"));
    assert_eq!(fails(&|b| drop(b.parameters.insert("minimo".into(), json!("diez")))), pair("parameters.minimo", "bad_parameter"));
    let mut b = bindings();
    b.parameters.insert("desde".into(), json!("2026-02-30"));
    assert_eq!(p.boards(&b).unwrap_err().code, "bad_parameter");
    b.parameters.insert("desde".into(), Value::Null);
    assert!(p.boards(&b).unwrap()[0].title.ends_with("2026-01-01"));
}

/// The DuckDB CLI of the app, when it is on this computer.
fn duckdb() -> Option<PathBuf> {
    let path = std::env::var_os("TRAMA_DUCKDB").map(PathBuf::from).or_else(|| {
        std::env::var_os("HOME").map(|h| Path::new(&h).join("Library/Application Support/com.microboxlabs.trama/capacidades/engine/2.0.1/duckdb"))
    })?;
    path.is_file().then_some(path)
}

fn quoted(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// Binds every step, table, control, board query and expected value of the package
/// on empty tables typed as the sources expect, and returns the columns of each view.
fn bind(bin: &Path, p: &Package) -> Result<HashMap<String, Vec<String>>, String> {
    let r = p.prep_recipe(&Bindings::placeholder(p.manifest())).map_err(|e| e.to_string())?;
    let mut script = String::new();
    let name_of: HashMap<&str, &str> = r.nodes.iter().map(|n| (n.id.as_str(), n.name.as_str())).collect();
    for n in &r.nodes {
        match &n.spec {
            Spec::Source(s) => {
                let columns: Vec<String> = s.expects.iter().flat_map(|e| &e.columns).map(|c| format!("{} {}", quoted(&c.name), c.kind.engine_type())).collect();
                script.push_str(&format!("create table {} ({});\n", n.name, columns.join(", ")));
            }
            Spec::Step(s) => script.push_str(&format!("create view {} as {};\n", n.name, s.code.trim().trim_end_matches(';'))),
            Spec::Table(_) => script.push_str(&format!("create view {} as select * from {};\n", n.name, name_of[n.inputs[0].as_str()])),
        }
    }
    let m = p.manifest();
    let mut checks: Vec<(String, String)> = m.controls.iter().map(|c| (format!("control {}", c.id), c.sql.clone())).collect();
    let board_queries = p.controls_board().map(|b| b.ops).unwrap_or_default().into_iter().filter(|o| o["op"] == "add_query");
    for (c, op) in m.controls.iter().zip(board_queries) {
        checks.push((format!("board of control {}", c.id), op["statement"].as_str().unwrap_or_default().to_string()));
    }
    for (i, tpl) in p.boards(&Bindings::default()).map_err(|e| e.to_string())?.iter().enumerate() {
        for op in tpl.ops.iter().filter(|o| o["op"] == "add_query") {
            checks.push((format!("board {i} {}", op["ref"]), op["statement"].as_str().unwrap_or_default().to_string()));
        }
    }
    for v in p.expected().map(|e| e.values).unwrap_or_default() {
        checks.push((format!("expected {}", v.title), v.sql));
    }
    for (i, (_, sql)) in checks.iter().enumerate() {
        script.push_str(&format!("create view zz_check_{i} as {};\n", sql.trim().trim_end_matches(';')));
    }
    script.push_str("select table_name, column_name from information_schema.columns order by table_name, ordinal_position;\n");
    let mut child = Command::new(bin)
        .args(["-no-init", "-batch", "-bail", "-json", ":memory:"])
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    std::io::Write::write_all(child.stdin.as_mut().unwrap(), script.as_bytes()).map_err(|e| e.to_string())?;
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(format!("{}\n{script}", String::from_utf8_lossy(&out.stderr)));
    }
    let rows: Vec<Value> = serde_json::from_slice(&out.stdout).map_err(|e| format!("{e}: {}", String::from_utf8_lossy(&out.stdout)))?;
    let mut columns: HashMap<String, Vec<String>> = HashMap::new();
    for row in rows {
        columns.entry(row["table_name"].as_str().unwrap_or_default().to_string()).or_default().push(row["column_name"].as_str().unwrap_or_default().to_string());
    }
    for (i, (what, _)) in checks.iter().enumerate() {
        let renamed = columns.remove(&format!("zz_check_{i}")).unwrap_or_default();
        columns.insert(what.clone(), renamed);
    }
    Ok(columns)
}

/// Columns a view's spec names: its key, value, category, series, time, sort, column list and formats.
fn named_columns(view: &Value) -> Vec<String> {
    let spec = &view["spec"];
    let mut out: Vec<String> = ["key", "value", "category", "series", "time"].iter().filter_map(|k| spec[*k].as_str().map(String::from)).collect();
    if view["kind"] == "table" {
        out.extend(spec["sort"].as_str().map(String::from));
    }
    for list in [&spec["columns"], &spec["formats"]] {
        for item in list.as_array().into_iter().flatten() {
            out.extend(item.as_str().or(item["column"].as_str()).map(String::from));
        }
    }
    out
}

#[test]
fn every_view_names_only_columns_its_query_returns() {
    let Some(bin) = duckdb() else {
        eprintln!("skipped: no DuckDB CLI (set TRAMA_DUCKDB)");
        return;
    };
    for p in catalog().iter().cloned() {
        let columns = bind(&bin, &p).unwrap_or_else(|e| panic!("{}: {e}", p.id()));
        for (i, tpl) in p.boards(&Bindings::default()).unwrap().iter().enumerate() {
            let node_query: HashMap<&str, &str> =
                tpl.ops.iter().filter(|o| o["op"] == "add_node").filter_map(|o| Some((o["ref"].as_str()?, o["queryId"].as_str()?))).collect();
            let fed: HashMap<&str, &str> = tpl
                .ops
                .iter()
                .filter(|o| o["op"] == "add_edge")
                .filter_map(|o| Some((o["to"].as_str()?, *node_query.get(o["from"].as_str()?)?)))
                .collect();
            for node in tpl.ops.iter().filter(|o| o["op"] == "add_node" && o["kind"] == "live") {
                let Some(r) = node["ref"].as_str() else { continue };
                let Some(q) = node["queryId"].as_str().or(fed.get(r).copied()) else { continue };
                let Some(have) = columns.get(&format!("board {i} \"{q}\"")) else { continue };
                for name in named_columns(&node["view"]) {
                    assert!(have.contains(&name), "{}: view {r} names column «{name}»; query {q} returns {have:?}", p.id());
                }
            }
        }
    }
}

#[test]
fn steps_controls_and_board_queries_bind_in_duckdb() {
    let Some(bin) = duckdb() else {
        eprintln!("skipped: no DuckDB CLI (set TRAMA_DUCKDB)");
        return;
    };
    for p in catalog().iter().cloned().chain(all_fixtures()) {
        let columns = bind(&bin, &p).unwrap_or_else(|e| panic!("{}: {e}", p.id()));
        for c in &p.manifest().controls {
            let have = &columns[&format!("control {}", c.id)];
            for k in &c.key {
                assert!(have.contains(k), "{}: control {} has no key column {k}; it has {have:?}", p.id(), c.id);
            }
            for part in c.message.split('{').skip(1) {
                let name = part.split('}').next().unwrap_or_default();
                assert!(have.iter().any(|h| h == name), "{}: the message of control {} names {{{name}}}; the columns are {have:?}", p.id(), c.id);
            }
            let shown = &columns[&format!("board of control {}", c.id)];
            if c.labels.is_empty() {
                assert_eq!(shown, have);
                continue;
            }
            let mut labelled: Vec<&String> = c.labels.keys().collect();
            let mut returned: Vec<&String> = have.iter().collect();
            labelled.sort();
            returned.sort();
            assert_eq!(labelled, returned, "{}: control {} labels {labelled:?}; label each column it returns, {returned:?}", p.id(), c.id);
            let headers: Vec<&str> = c.labels.values().filter_map(Value::as_str).collect();
            assert_eq!(shown, &headers, "{}: the board of control {}", p.id(), c.id);
        }
    }
}

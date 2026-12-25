//! Tests against the real engine (`TRAMA_TEST_PREP_ENGINE=1`): lockdown, every
//! file format, steps, checks, tables, staleness, quality, sample pass, cancel,
//! project queries. The engine is installed through the crate's capability code.

mod common;

use common::*;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use trama_prep::recipe::RecipeQuery;
use trama_prep::{Cancel, ColumnType, Engine, Export, ExportFuture, NodeStatus, OnState, Pass, PrepState, Quality, QuerySource, RunOptions, RunStatus, Tab};

async fn engine_and_datos(name: &str) -> (Engine, std::path::PathBuf) {
    let caps = capabilities().await;
    let p = project(name);
    std::fs::create_dir_all(p.join("datos")).unwrap();
    (Engine::new(caps.binary("engine").unwrap()), p)
}

fn sql(p: &Path) -> String {
    format!("'{}'", p.to_string_lossy())
}

#[tokio::test]
async fn capability_installs_with_a_marker_and_runs() {
    if !live() {
        return;
    }
    let caps = capabilities().await;
    let status = caps.status();
    let engine = status.iter().find(|c| c.name == "engine").unwrap();
    assert_eq!(engine.status, trama_prep::capability::Status::Ready);
    let bin = caps.binary("engine").unwrap();
    assert!(bin.parent().unwrap().join(trama_prep::capability::MARKER).is_file());
    assert!(bin.parent().unwrap().ends_with("engine/2.0.1"));
    assert!(Engine::new(bin).version().await.unwrap().starts_with("v2.0.1"));
    let uv = caps.install("python", |_| {}).await.unwrap();
    assert!(uv.parent().unwrap().ends_with("python/0.13.15") && uv.parent().unwrap().join(trama_prep::capability::MARKER).is_file());
    assert!(caps.status().iter().all(|c| c.status == trama_prep::capability::Status::Ready));
}

#[tokio::test]
async fn lockdown_refuses_files_outside_datos_attach_install_and_copy_out() {
    if !live() {
        return;
    }
    let (engine, p) = engine_and_datos("lockdown").await;
    let datos = p.join("datos");
    let inside = write(&p, "datos/in.csv", "a\n1\n");
    let outside = write(&p, "trabajo/out.csv", "a\n1\n");
    let sibling = write(&p, "datos_x/s.csv", "a\n1\n");
    let c = Cancel::default();
    let t = Duration::from_secs(60);
    let ok = engine.query(&datos, &format!("SELECT * FROM read_csv({})", sql(&inside)), &c, t).await.unwrap();
    assert_eq!(ok.rows.len(), 1);
    let refused = [
        format!("SELECT * FROM read_csv({})", sql(&outside)),
        format!("SELECT * FROM read_csv({})", sql(&sibling)),
        format!("SELECT * FROM read_csv({})", sql(&datos.join("../trabajo/out.csv"))),
        "SELECT * FROM read_text('/etc/hosts')".to_string(),
        "SELECT * FROM read_csv('https://example.com/a.csv')".to_string(),
    ];
    for q in refused {
        let e = engine.query(&datos, &q, &c, t).await.unwrap_err();
        assert!(e.message.contains("Permission Error"), "{q}: {e:?}");
    }
    let statements = [
        format!("ATTACH {} AS other", sql(&p.join("trabajo/other.db"))),
        "INSTALL httpfs".to_string(),
        "INSTALL httpfs FROM core".to_string(),
        "LOAD httpfs".to_string(),
        "SET extension_directories = ['/tmp']".to_string(),
        format!("COPY (SELECT 1 AS a) TO {}", sql(&p.join("trabajo/written.csv"))),
        "SET enable_external_access = true".to_string(),
        "SET allowed_directories = ['/']".to_string(),
        "SET temp_directory = '/tmp'".to_string(),
        "SET lock_configuration = false".to_string(),
        format!(".shell touch {}", p.join("trabajo/shell").display()),
        format!(".output {}", p.join("trabajo/output.txt").display()),
    ];
    for s in &statements {
        let e = engine.execute(&datos, &[s.as_str()], &c, t).await;
        assert!(e.is_err(), "{s} was allowed");
    }
    for f in ["written.csv", "other.db", "shell", "output.txt"] {
        assert!(!p.join("trabajo").join(f).exists(), "{f} was written");
    }
    fn extensions(dir: &Path, found: &mut Vec<std::path::PathBuf>) {
        for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            if e.path().is_dir() {
                extensions(&e.path(), found);
            } else if e.file_name().to_string_lossy().contains(".duckdb_extension") {
                found.push(e.path());
            }
        }
    }
    let mut found = vec![];
    extensions(&p, &mut found);
    assert!(found.is_empty(), "an extension was downloaded: {found:?}");
    engine.execute(&datos, &[&format!("COPY (SELECT 1 AS a) TO {}", sql(&datos.join("w.csv")))], &c, t).await.unwrap();
    assert!(datos.join("w.csv").exists(), "writes inside datos/ are allowed");
    assert_eq!(engine.query(&datos, "SELECT 1 AS a; SELECT 2 AS b", &c, t).await.unwrap_err().code, "not_one_select");
    let env = engine.query(&datos, "SELECT getenv('HOME') AS h", &c, t).await;
    assert!(env.is_err(), "the environment is not readable");
}

#[tokio::test]
async fn timeout_and_cancel_kill_the_engine() {
    if !live() {
        return;
    }
    let (engine, p) = engine_and_datos("timeout").await;
    let heavy = "SELECT sum(hash(i)) AS s FROM range(100000000000) t(i)";
    let started = std::time::Instant::now();
    let e = engine.query(&p.join("datos"), heavy, &Cancel::default(), Duration::from_secs(1)).await.unwrap_err();
    assert_eq!(e.code, "timeout");
    assert!(started.elapsed() < Duration::from_secs(5));
    let cancel = Cancel::default();
    let c2 = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(500)).await;
        c2.cancel();
    });
    let e = engine.query(&p.join("datos"), heavy, &cancel, Duration::from_secs(60)).await.unwrap_err();
    assert_eq!(e.code, "cancelled");
    assert!(started.elapsed() < Duration::from_secs(8));
}

#[tokio::test]
async fn typed_rows_keep_text_dates_and_decimals() {
    if !live() {
        return;
    }
    let (engine, p) = engine_and_datos("typed").await;
    let rows = engine
        .query(
            &p.join("datos"),
            "SELECT '00123' AS code, 12.30::DECIMAL(10,2) AS price, 'nan'::DOUBLE AS bad, DATE '2026-01-02' AS day, TIMESTAMP '2026-01-02 03:04:05' AS at, TIMESTAMPTZ '2026-01-02 03:04:05+00' AS atz, true AS ok, 7::BIGINT AS n",
            &Cancel::default(),
            Duration::from_secs(60),
        )
        .await
        .unwrap();
    let kinds: Vec<ColumnType> = rows.columns.iter().map(|c| c.kind).collect();
    assert_eq!(kinds, [ColumnType::Text, ColumnType::Number, ColumnType::Number, ColumnType::Date, ColumnType::Datetime, ColumnType::Datetime, ColumnType::Boolean, ColumnType::Integer]);
    let r = &rows.rows[0];
    assert_eq!(r["code"], "00123");
    assert_eq!(r["price"], "12.30");
    assert_eq!(r["bad"], Value::Null);
    assert_eq!(r["day"], "2026-01-02");
    assert_eq!(r["at"], "2026-01-02T03:04:05");
    assert_eq!(r["atz"], "2026-01-02T03:04:05Z");
    assert_eq!(r["n"], 7);
}

fn rows_of(page: &trama_prep::RowsPage, col: &str) -> Vec<Value> {
    page.rows.iter().map(|r| r[col].clone()).collect()
}

async fn load_and_read(prep: &trama_prep::Prep, p: &Path, file: &Path, origin: Value) -> trama_prep::RowsPage {
    let r = recipe(vec![file_source_with("n1", "src", origin)]);
    let state = prep.load_file(p, &r, "n1", file, common::quiet()).await.unwrap();
    assert_eq!(state.nodes["n1"].status, NodeStatus::Done);
    prep.rows(p, "b_test", "n1", &Tab::Result, 0, 100).await.unwrap()
}

fn kind(page: &trama_prep::RowsPage, col: &str) -> ColumnType {
    page.columns.iter().find(|c| c.name == col).unwrap_or_else(|| panic!("no column {col} in {:?}", page.columns)).kind
}

#[tokio::test]
async fn csv_tsv_json_and_parquet_load_typed() {
    if !live() {
        return;
    }
    let prep = prep().await;
    let p = project("formats");
    let csv = write(&p, "trabajo/trips.csv", "Report of trips\n\ncode,,code,amount,day,at\n00123,a,b,1.5,2026-01-02,2026-01-02 10:00:00\n45,c,d,2,2026-01-03,2026-01-03 11:30:00\n");
    let page = load_and_read(&prep, &p, &csv, json!({ "type": "file", "headerRow": 3 })).await;
    let names: Vec<&str> = page.columns.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(names, ["code", "column_2", "code_2", "amount", "day", "at"]);
    assert_eq!(rows_of(&page, "code"), [json!("00123"), json!("45")]);
    assert_eq!((kind(&page, "code"), kind(&page, "amount"), kind(&page, "day"), kind(&page, "at")), (ColumnType::Text, ColumnType::Number, ColumnType::Date, ColumnType::Datetime));
    assert_eq!(page.rows[0]["at"], "2026-01-02T10:00:00");
    let loads = p.join("datos/fuentes/b_test/n1/cargas");
    let load = std::fs::read_dir(&loads).unwrap().flatten().next().unwrap().path();
    assert!(load.join("original.csv").is_file() && load.join("datos.parquet").is_file());
    assert!(load.file_name().unwrap().to_string_lossy().ends_with('Z'));

    let tsv = write(&p, "trabajo/t.tsv", "id\tname\n007\tAna\n008\tBo\n");
    let page = load_and_read(&prep, &p, &tsv, json!({ "type": "file" })).await;
    assert_eq!(rows_of(&page, "id"), [json!("007"), json!("008")]);

    let semi = write(&p, "trabajo/semi.csv", "id;v\n1;x\n");
    let page = load_and_read(&prep, &p, &semi, json!({ "type": "file", "delimiter": ";" })).await;
    assert_eq!(page.rows[0]["v"], "x");

    let latin = p.join("trabajo/latin.csv");
    std::fs::write(&latin, b"name,n\nJos\xe9,1\n").unwrap();
    let page = load_and_read(&prep, &p, &latin, json!({ "type": "file", "encoding": "latin-1" })).await;
    assert_eq!(page.rows[0]["name"], "José");
    let page = load_and_read(&prep, &p, &latin, json!({ "type": "file" })).await;
    assert_eq!(page.rows[0]["name"], "José", "latin-1 is detected");
    let cp1252 = p.join("trabajo/cp1252.csv");
    std::fs::write(&cp1252, b"name,n\nO\x92Brien \x8aibenik,1\n").unwrap();
    let page = load_and_read(&prep, &p, &cp1252, json!({ "type": "file" })).await;
    assert_eq!(page.rows[0]["name"], "O\u{2019}Brien \u{160}ibenik", "Windows-1252 bytes the engine's latin-1 rejects");
    let profile = prep.file_profile(&p, &latin, &Default::default()).await.unwrap();
    assert_eq!((profile.encoding.as_deref(), profile.delimiter.as_deref()), (Some("latin-1"), Some(",")));
    let profile = prep.file_profile(&p, &semi, &Default::default()).await.unwrap();
    assert_eq!((profile.encoding.as_deref(), profile.delimiter.as_deref(), profile.columns.len()), (Some("utf-8"), Some(";"), 2));
    let bom = p.join("trabajo/bom.csv");
    std::fs::write(&bom, "\u{feff}name,n\nJosé,1\n").unwrap();
    let profile = prep.file_profile(&p, &bom, &Default::default()).await.unwrap();
    assert_eq!((profile.encoding.as_deref(), profile.columns[0].name.as_str()), (Some("utf-8"), "name"));
    let e = prep.file_profile(&p, &semi, &trama_prep::FileOptions { header_row: Some(0), ..Default::default() }).await.unwrap_err();
    assert_eq!(e.code, "bad_header_row");

    let json_file = write(&p, "trabajo/a.json", r#"[{"id":"001","n":1,"day":"2026-02-01"},{"id":"002","n":2,"day":"2026-02-02"}]"#);
    let page = load_and_read(&prep, &p, &json_file, json!({ "type": "file" })).await;
    assert_eq!((page.rows.len(), page.rows[0]["id"].clone()), (2, json!("001")));
    assert_eq!(kind(&page, "day"), ColumnType::Date);

    let ndjson = write(&p, "trabajo/b.ndjson", "{\"id\":\"001\",\"n\":1}\n{\"id\":\"002\",\"n\":2.5}\n");
    let page = load_and_read(&prep, &p, &ndjson, json!({ "type": "file" })).await;
    assert_eq!(kind(&page, "n"), ColumnType::Number);

    let engine = Engine::new(prep.capabilities().binary("engine").unwrap());
    let parquet = p.join("datos/made.parquet");
    engine.execute(&p.join("datos"), &[&format!("COPY (SELECT '0042' AS code, DATE '2026-03-01' AS day) TO {} (FORMAT parquet)", sql(&parquet))], &Cancel::default(), Duration::from_secs(60)).await.unwrap();
    let moved = write(&p, "trabajo/made.parquet", "");
    std::fs::copy(&parquet, &moved).unwrap();
    let page = load_and_read(&prep, &p, &moved, json!({ "type": "file" })).await;
    assert_eq!((page.rows[0]["code"].clone(), kind(&page, "day")), (json!("0042"), ColumnType::Date));

    let loads: Vec<_> = std::fs::read_dir(&loads).unwrap().flatten().filter(|e| !e.file_name().to_string_lossy().starts_with('.')).collect();
    assert_eq!(loads.len(), 2, "two most recent loads are kept");
}

#[tokio::test]
async fn txt_files_load_with_the_detected_delimiter_and_encoding() {
    if !live() {
        return;
    }
    let prep = prep().await;
    let p = project("txt");
    let fbl5n = "Sociedad\tCliente\tNombre 1\tClase de documento\tNº documento\tEjercicio\tPosición\tFecha de contabilización\tVencimiento neto\tImporte en ML\tMoneda local\tFecha de compensación\tReferencia\r\n\
                 CL10\t2100001\tAutomotora Quillay\tRV\t9000000101\t2026\t1\t15.11.2026\t15.12.2026\t38.104.000\tCLP\t22.12.2026\t90000101\r\n\
                 CL10\t2100001\tAutomotora Quillay\tDZ\t1400000055\t2026\t1\t22.12.2026\t22.12.2026\t38.104.000-\tCLP\t22.12.2026\t\r\n";
    let mut utf16 = vec![0xFF, 0xFE];
    utf16.extend(fbl5n.encode_utf16().flat_map(u16::to_le_bytes));
    let sap = p.join("trabajo/FBL5N.txt");
    std::fs::write(&sap, &utf16).unwrap();
    let profile = prep.file_profile(&p, &sap, &Default::default()).await.unwrap();
    assert_eq!((profile.encoding.as_deref(), profile.delimiter.as_deref(), profile.rows, profile.columns.len()), (Some("utf-16"), Some("\t"), 2, 13));
    let page = load_and_read(&prep, &p, &sap, json!({ "type": "file" })).await;
    assert_eq!(rows_of(&page, "Nombre 1"), [json!("Automotora Quillay"), json!("Automotora Quillay")]);
    assert_eq!(rows_of(&page, "Importe en ML"), [json!("38.104.000"), json!("38.104.000-")]);
    assert_eq!((kind(&page, "Fecha de contabilización"), page.rows[0]["Fecha de contabilización"].clone()), (ColumnType::Date, json!("2026-11-15")));
    assert_eq!(kind(&page, "Posición"), ColumnType::Integer);

    for (name, d) in [("semi.txt", ";"), ("pipe.txt", "|"), ("comma.txt", ",")] {
        let f = write(&p, &format!("trabajo/{name}"), &format!("Material{d}Centro{d}Cantidad\nORV-GLA-01{d}1100{d}5\nMIR-CIE-01{d}1200{d}3-\n"));
        let profile = prep.file_profile(&p, &f, &Default::default()).await.unwrap();
        assert_eq!((profile.delimiter.as_deref(), profile.columns.len()), (Some(d), 3), "{name}");
    }
    let cp1252 = p.join("trabajo/MB51.txt");
    std::fs::write(&cp1252, b"Material;Posici\xf3n;Cantidad\nR-1001;1;50\nR-1001;2;5-\n").unwrap();
    let page = load_and_read(&prep, &p, &cp1252, json!({ "type": "file" })).await;
    assert_eq!(rows_of(&page, "Cantidad"), [json!("50"), json!("5-")]);
    assert_eq!(kind(&page, "Posición"), ColumnType::Integer);
}

#[tokio::test]
async fn excel_xlsx_and_ods_load_typed_with_a_later_header_row() {
    if !live() {
        return;
    }
    let prep = prep().await;
    let p = project("excel");
    let xlsx = p.join("trabajo/book.xlsx");
    {
        use rust_xlsxwriter::{Format, Workbook};
        let mut wb = Workbook::new();
        let ws = wb.add_worksheet();
        ws.set_name("Resumen").unwrap();
        let date = Format::new().set_num_format("yyyy-mm-dd");
        let datetime = Format::new().set_num_format("yyyy-mm-dd hh:mm");
        ws.write_string(0, 0, "Fleet report").unwrap();
        for (c, h) in ["code", "", "code", "amount", "day", "at", "ok"].iter().enumerate() {
            if !h.is_empty() {
                ws.write_string(2, c as u16, *h).unwrap();
            }
        }
        let rows = [("00123", "x", "y", 10.0, (2026, 1, 2), (2026, 1, 2, 10, 30), true), ("00999", "z", "w", 12.5, (2026, 1, 3), (2026, 1, 3, 8, 0), false)];
        for (i, (code, a, b, amount, d, t, ok)) in rows.iter().enumerate() {
            let r = 3 + i as u32;
            ws.write_string(r, 0, *code).unwrap();
            ws.write_string(r, 1, *a).unwrap();
            ws.write_string(r, 2, *b).unwrap();
            ws.write_number(r, 3, *amount).unwrap();
            ws.write_datetime_with_format(r, 4, chrono::NaiveDate::from_ymd_opt(d.0, d.1, d.2).unwrap(), &date).unwrap();
            ws.write_datetime_with_format(r, 5, chrono::NaiveDate::from_ymd_opt(t.0, t.1, t.2).unwrap().and_hms_opt(t.3, t.4, 0).unwrap(), &datetime).unwrap();
            ws.write_boolean(r, 6, *ok).unwrap();
        }
        wb.add_worksheet().set_name("Otra").unwrap();
        wb.save(&xlsx).unwrap();
    }
    let profile = prep.file_profile(&p, &xlsx, &trama_prep::FileOptions { header_row: Some(3), ..Default::default() }).await.unwrap();
    assert_eq!(profile.sheets.as_deref(), Some(&["Resumen".to_string(), "Otra".to_string()][..]));
    assert_eq!((profile.format.as_str(), profile.header_row, profile.rows), ("xlsx", 3, 2));
    assert_eq!((profile.encoding.as_deref(), profile.delimiter.as_deref()), (None, None));
    let page = load_and_read(&prep, &p, &xlsx, json!({ "type": "file", "headerRow": 3 })).await;
    let names: Vec<&str> = page.columns.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(names, ["code", "column_2", "code_2", "amount", "day", "at", "ok"]);
    assert_eq!(rows_of(&page, "code"), [json!("00123"), json!("00999")]);
    assert_eq!(
        [kind(&page, "code"), kind(&page, "amount"), kind(&page, "day"), kind(&page, "at"), kind(&page, "ok")],
        [ColumnType::Text, ColumnType::Number, ColumnType::Date, ColumnType::Datetime, ColumnType::Boolean]
    );
    assert_eq!(page.rows[0]["day"], "2026-01-02");
    assert_eq!(page.rows[0]["at"], "2026-01-02T10:30:00");

    let missing = prep.file_profile(&p, &xlsx, &trama_prep::FileOptions { sheet: Some("Nope".into()), ..Default::default() }).await.unwrap_err();
    assert_eq!(missing.code, "unknown_sheet");

    let ods = p.join("trabajo/book.ods");
    write_ods(&ods);
    let page = load_and_read(&prep, &p, &ods, json!({ "type": "file" })).await;
    assert_eq!(rows_of(&page, "code"), [json!("00123")]);
    assert_eq!((kind(&page, "code"), kind(&page, "day"), kind(&page, "amount")), (ColumnType::Text, ColumnType::Date, ColumnType::Number));
    assert_eq!(page.rows[0]["day"], "2026-04-05");
}

fn write_ods(path: &Path) {
    use std::io::Write;
    let content = r#"<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.2">
<office:body><office:spreadsheet><table:table table:name="Hoja1">
<table:table-row><table:table-cell office:value-type="string"><text:p>code</text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>day</text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>amount</text:p></table:table-cell></table:table-row>
<table:table-row><table:table-cell office:value-type="string"><text:p>00123</text:p></table:table-cell><table:table-cell office:value-type="date" office:date-value="2026-04-05"><text:p>05/04/2026</text:p></table:table-cell><table:table-cell office:value-type="float" office:value="12.5"><text:p>12,5</text:p></table:table-cell></table:table-row>
</table:table></office:spreadsheet></office:body></office:document-content>"#;
    let manifest = r#"<?xml version="1.0" encoding="UTF-8"?>
<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.spreadsheet"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>"#;
    let mut zip = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
    let stored = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    for (name, body) in [("mimetype", "application/vnd.oasis.opendocument.spreadsheet"), ("content.xml", content), ("META-INF/manifest.xml", manifest)] {
        zip.start_file(name, stored).unwrap();
        zip.write_all(body.as_bytes()).unwrap();
    }
    zip.finish().unwrap();
}

#[tokio::test]
async fn files_that_are_not_what_their_extension_says_fail_with_wrong_format() {
    if !live() {
        return;
    }
    let prep = prep().await;
    let p = project("wrong");
    let ods = p.join("trabajo/real.ods");
    write_ods(&ods);
    let fake_csv = p.join("trabajo/fake.csv");
    std::fs::copy(&ods, &fake_csv).unwrap();
    let fake_parquet = write(&p, "trabajo/fake.parquet", "a,b\n1,2\n");
    let fake_xlsx = write(&p, "trabajo/fake.xlsx", "a,b\n1,2\n");
    let fake_json = write(&p, "trabajo/fake.json", "a,b\n1,2\n");
    for f in [&fake_csv, &fake_parquet, &fake_xlsx, &fake_json] {
        let e = prep.file_profile(&p, f, &Default::default()).await.unwrap_err();
        assert_eq!(e.code, "wrong_format", "{}: {e:?}", f.display());
        assert!(e.message.contains(&f.file_name().unwrap().to_string_lossy().to_string()), "{e:?}");
    }
    let e = prep.file_profile(&p, &write(&p, "trabajo/a.xml", "<a/>"), &Default::default()).await.unwrap_err();
    assert_eq!(e.code, "unsupported_format");
}

#[tokio::test]
async fn a_file_load_reports_the_file_while_it_runs() {
    if !live() {
        return;
    }
    let prep = prep().await;
    let p = project("loading");
    let csv = write(&p, "trabajo/viajes.csv", &trips_csv(10));
    let r = recipe(vec![file_source_with("n1", "src", json!({ "type": "file" }))]);
    let seen: Arc<Mutex<Vec<PrepState>>> = Arc::default();
    let s = seen.clone();
    let on: OnState = Arc::new(move |st: &PrepState| s.lock().unwrap().push(st.clone()));
    let done = prep.load_file(&p, &r, "n1", &csv, on).await.unwrap();
    let seen = seen.lock().unwrap();
    let first = &seen[0].nodes["n1"];
    assert_eq!(first.status, NodeStatus::Running);
    let load = first.load.as_ref().unwrap();
    assert_eq!((load.id.as_str(), load.file.as_deref()), ("", Some("viajes.csv")));
    assert_eq!(seen.last().unwrap(), &done);
    assert_eq!(done.nodes["n1"].load.as_ref().unwrap().file.as_deref(), Some("viajes.csv"));
}

#[tokio::test]
async fn a_reload_reads_the_stored_file_with_the_changed_options() {
    if !live() {
        return;
    }
    let prep = prep().await;
    let p = project("reload_file");
    let csv = write(&p, "trabajo/informe.csv", "Informe de viajes\nid,toneladas\n1,20\n2,30\n");
    let first = recipe(vec![file_source_with("n1", "src", json!({ "type": "file" }))]);
    let loaded = prep.load_file(&p, &first, "n1", &csv, quiet()).await.unwrap();
    assert_eq!(loaded.nodes["n1"].rows_out, Some(3));
    std::fs::remove_file(&csv).unwrap();

    let second = recipe(vec![file_source_with("n1", "src", json!({ "type": "file", "headerRow": 2 }))]);
    let state = run(&prep, &p, &second, RunOptions { reload: Some(vec!["n1".into()]), ..Default::default() }).await;
    let node = &state.nodes["n1"];
    assert_eq!((node.status, node.rows_out, node.error.as_ref().map(|e| e.code.as_str())), (NodeStatus::Done, Some(2), None));
    assert_eq!(node.load.as_ref().unwrap().file.as_deref(), Some("informe.csv"));
    let page = prep.rows(&p, "b_test", "n1", &Tab::Result, 0, 10).await.unwrap();
    assert_eq!(page.columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["id", "toneladas"]);
}

#[tokio::test]
async fn csv_profile_reports_columns_samples_and_preview() {
    if !live() {
        return;
    }
    let prep = prep().await;
    let p = project("profile_file");
    let csv = write(&p, "trabajo/t.csv", &trips_csv(30));
    let profile = prep.file_profile(&p, &csv, &Default::default()).await.unwrap();
    assert_eq!((profile.format.as_str(), profile.rows, profile.header_row, profile.preview.len()), ("csv", 30, 1, 20));
    let code = profile.columns.iter().find(|c| c.name == "code").unwrap();
    assert_eq!((code.kind, code.complete), (ColumnType::Text, 1.0));
    assert!(code.samples.contains(&"00000".to_string()) && code.samples.len() <= 5);
    assert_eq!(profile.preview[0][1], json!("00000"));
    assert!(!p.join("datos/fuentes").exists(), "profiling does not load");

    let mut late = String::from("id,camion,salida\n");
    for i in 0..60 {
        let (camion, salida) = if i < 30 { ("", "") } else { (["CAM-03", "CAM-01", "CAM-03", "CAM-07", "CAM-02", "CAM-05", "CAM-09"][i % 7], "2026-03-01 08:30:00") };
        late.push_str(&format!("{i},{camion},{salida}\n"));
    }
    let profile = prep.file_profile(&p, &write(&p, "trabajo/late.csv", &late), &Default::default()).await.unwrap();
    let column = |name: &str| profile.columns.iter().find(|c| c.name == name).unwrap().clone();
    assert_eq!((column("camion").complete, column("camion").samples), (0.5, vec!["CAM-03".to_string(), "CAM-07".into(), "CAM-02".into(), "CAM-05".into(), "CAM-09".into()]));
    assert_eq!(column("salida").samples, vec!["2026-03-01T08:30:00".to_string()]);
    assert_eq!(column("id").samples, ["0", "1", "2", "3", "4"]);
}

fn two_sources_recipe(extra_step: Value, checks: Value) -> trama_prep::Recipe {
    recipe(vec![
        file_source("n1", "trips"),
        file_source("n2", "fleets"),
        step("n3", "joined", &["n1", "n2"], "SELECT t.*, f.label FROM trips t JOIN fleets f USING (fleet)", extra_step),
        step("n4", "per_fleet", &["n3"], "SELECT fleet, count(*) AS trips, sum(amount) AS amount FROM joined GROUP BY fleet ORDER BY fleet", json!({ "technique": "group", "checks": checks })),
        table("n5", "fleet_totals", "n4", json!({ "columns": { "trips": "Trips of the fleet" }, "checks": [{ "type": "unique", "columns": ["fleet"] }] })),
    ])
}

async fn loaded_two_sources(prep: &trama_prep::Prep, p: &Path, r: &trama_prep::Recipe, n: usize) {
    let trips = write(p, "trabajo/trips.csv", &trips_csv(n));
    let fleets = write(p, "trabajo/fleets.csv", "fleet,label\nF0,North\nF1,South\n");
    prep.load_file(p, r, "n1", &trips, common::quiet()).await.unwrap();
    prep.load_file(p, r, "n2", &fleets, common::quiet()).await.unwrap();
}

#[tokio::test]
async fn steps_count_rows_with_and_without_key_and_publish_a_table() {
    if !live() {
        return;
    }
    let prep = prep().await;
    let p = project("accounting");
    let r = two_sources_recipe(json!({ "technique": "join", "main": "trips", "key": ["trip_id"] }), json!([]));
    loaded_two_sources(&prep, &p, &r, 300).await;
    let state = run_all(&prep, &p, &r).await;
    assert_eq!(state.run.as_ref().unwrap().status, RunStatus::Done, "{state:#?}");
    let joined = &state.nodes["n3"];
    assert_eq!((joined.rows_in, joined.rows_out), (Some(300), Some(200)));
    assert_eq!((joined.rows_left_out, joined.duplicates), (Some(100), Some(0)));
    let grouped = &state.nodes["n4"];
    assert_eq!((grouped.rows_in, grouped.rows_out, grouped.rows_left_out), (Some(200), Some(2), None));
    assert!(p.join("datos/pasos/b_test/n3/fuera.parquet").is_file());
    assert!(!p.join("datos/pasos/b_test/n4/fuera.parquet").exists());

    let out = prep.rows(&p, "b_test", "n3", &Tab::Out, 0, 500).await.unwrap();
    assert_eq!(out.total, 100);
    assert!(out.rows.iter().all(|r| r["fleet"] == "F2"));
    let input = prep.rows(&p, "b_test", "n3", &Tab::In, 10, 5).await.unwrap();
    assert_eq!((input.total, input.rows.len(), input.rows[0]["trip_id"].clone()), (300, 5, json!(10)));

    let manifests = prep.tables(&p);
    assert_eq!(manifests.len(), 1);
    let m = &manifests[0];
    assert_eq!((m.name.as_str(), m.rows, m.quality, m.board.as_str(), m.node.as_str()), ("fleet_totals", 2, Quality::Complete, "b_test", "n5"));
    assert_eq!(m.columns.iter().find(|c| c.name == "trips").unwrap().description.as_deref(), Some("Trips of the fleet"));
    assert!(m.checks[0].ok && m.bytes > 0 && m.recipe.len() == 64);
    assert!(p.join("datos/tablas/fleet_totals/datos.parquet").is_file());
    assert!(p.join("datos/recetas/b_test.json").is_file());

    let log: Value = serde_json::from_slice(&std::fs::read(p.join("datos/ejecuciones").join(format!("{}.json", state.run.as_ref().unwrap().id))).unwrap()).unwrap();
    assert_eq!(log["status"], "done");
    assert!(log["engine"].as_str().unwrap().starts_with("v2.0.1"));
    assert_eq!(log["nodes"].as_array().unwrap().len(), 3);
    assert!(log["nodes"][0]["bytesRead"].as_u64().unwrap() > 0 && log["nodes"][0]["bytesWritten"].as_u64().unwrap() > 0);

    let dup = two_sources_recipe(json!({ "technique": "join", "main": "fleets", "key": ["fleet"] }), json!([]));
    let state = run_all(&prep, &p, &dup).await;
    let joined = &state.nodes["n3"];
    assert_eq!((joined.rows_in, joined.rows_left_out, joined.duplicates), (Some(2), Some(0), Some(198)));
}

#[tokio::test]
async fn each_check_type_counts_and_lists_failing_rows() {
    if !live() {
        return;
    }
    let prep = prep().await;
    let p = project("checks");
    let r = recipe(vec![
        file_source("n1", "people"),
        step(
            "n2",
            "checked",
            &["n1"],
            "SELECT * FROM people",
            json!({ "checks": [
                { "type": "unique", "columns": ["id"] },
                { "type": "complete", "columns": ["name", "age"] },
                { "type": "condition", "sql": "age >= 18", "says": "adults only" },
                { "type": "unique", "columns": ["name"] }
            ] }),
        ),
    ]);
    let csv = write(&p, "trabajo/people.csv", "id,name,age\n1,Ana,30\n1,Bo,17\n2,,40\n3,Cy,\n4,Di,50\n");
    prep.load_file(&p, &r, "n1", &csv, common::quiet()).await.unwrap();
    let state = run_all(&prep, &p, &r).await;
    let checks = state.nodes["n2"].checks.clone().unwrap();
    let failing: Vec<(bool, u64)> = checks.iter().map(|c| (c.ok, c.failing)).collect();
    assert_eq!(failing, [(false, 2), (false, 2), (false, 2), (true, 0)]);
    assert_eq!(state.run.unwrap().status, RunStatus::Done, "a failing check does not stop the run");
    let unique = prep.rows(&p, "b_test", "n2", &Tab::Check(0), 0, 10).await.unwrap();
    assert_eq!(rows_of(&unique, "name"), [json!("Ana"), json!("Bo")]);
    assert!(unique.columns.iter().all(|c| c.name != "_prep_n"));
    let cond = prep.rows(&p, "b_test", "n2", &"check:2".parse().unwrap(), 0, 10).await.unwrap();
    assert_eq!(rows_of(&cond, "id"), [json!(1), json!(3)]);
}

#[tokio::test]
async fn a_changed_spec_makes_the_node_and_its_descendants_stale() {
    if !live() {
        return;
    }
    let prep = prep().await;
    let p = project("stale");
    let r = two_sources_recipe(json!({}), json!([]));
    loaded_two_sources(&prep, &p, &r, 30).await;
    let before = prep.state(&p, &r).unwrap();
    assert!(["n3", "n4", "n5"].iter().all(|n| before.nodes[*n].status == NodeStatus::Stale));
    assert_eq!(before.nodes["n1"].status, NodeStatus::Done);
    run_all(&prep, &p, &r).await;
    let done = prep.state(&p, &r).unwrap();
    assert!(done.nodes.values().all(|n| n.status == NodeStatus::Done), "{done:#?}");

    let mut changed = r.clone();
    if let trama_prep::recipe::Spec::Step(s) = &mut changed.nodes[3].spec {
        s.code = "SELECT fleet, count(*) AS trips FROM joined GROUP BY fleet".into();
    }
    let st = prep.state(&p, &changed).unwrap();
    let statuses: Vec<NodeStatus> = ["n1", "n2", "n3", "n4", "n5"].iter().map(|n| st.nodes[*n].status).collect();
    assert_eq!(statuses, [NodeStatus::Done, NodeStatus::Done, NodeStatus::Done, NodeStatus::Stale, NodeStatus::Stale]);
    let state = run_all(&prep, &p, &changed).await;
    assert_eq!(state.run.as_ref().unwrap().order, ["n4", "n5"], "only stale nodes run");
    assert!(state.nodes.values().all(|n| n.status == NodeStatus::Done));

    let mut retitled = changed.clone();
    if let trama_prep::recipe::Spec::Step(s) = &mut retitled.nodes[3].spec {
        s.title = "Another title".into();
    }
    assert!(prep.state(&p, &retitled).unwrap().nodes.values().all(|n| n.status == NodeStatus::Done));

    let trips = write(&p, "trabajo/trips2.csv", &trips_csv(40));
    let st = prep.load_file(&p, &changed, "n1", &trips, common::quiet()).await.unwrap();
    assert_eq!((st.nodes["n2"].status, st.nodes["n3"].status, st.nodes["n5"].status), (NodeStatus::Done, NodeStatus::Stale, NodeStatus::Stale));

    let forced = run(&prep, &p, &changed, RunOptions { nodes: Some(vec!["n5".into()]), ..Default::default() }).await;
    assert_eq!(forced.run.unwrap().order, ["n3", "n4", "n5"]);
}

#[tokio::test]
async fn example_rows_waiting_sources_and_quality_propagate() {
    if !live() {
        return;
    }
    let prep = prep().await;
    let p = project("quality");
    let example = json!({ "id": "n1", "kind": "source", "name": "planned", "inputs": [], "spec": {
        "name": "planned", "title": "Planned", "origin": { "type": "file" },
        "expects": { "columns": [{ "name": "code", "type": "text" }, { "name": "day", "type": "date" }, { "name": "n", "type": "integer" }] },
        "example": { "rows": [["00123", "2026-05-01", 3], ["00124", "2026-05-02", 4]] } } });
    let r = recipe(vec![
        example,
        file_source("n2", "actual"),
        step("n3", "from_example", &["n1"], "SELECT * FROM planned", json!({})),
        step("n4", "from_waiting", &["n2"], "SELECT * FROM actual", json!({})),
        step("n5", "both", &["n3", "n6"], "SELECT * FROM from_example", json!({ "main": "from_example" })),
        file_source("n6", "real"),
        table("n7", "planned_table", "n3", json!({})),
        step("n8", "py", &["n6"], "print(1)", json!({ "language": "python", "technique": "program" })),
        step("n9", "after_py", &["n8"], "SELECT * FROM py", json!({})),
    ]);
    let real = write(&p, "trabajo/real.csv", "code,day,n\n00999,2026-05-03,9\n");
    prep.load_file(&p, &r, "n6", &real, common::quiet()).await.unwrap();
    let st = prep.state(&p, &r).unwrap();
    assert_eq!((st.nodes["n2"].status, st.nodes["n1"].status, st.nodes["n8"].status), (NodeStatus::WaitingFile, NodeStatus::Stale, NodeStatus::NeedsReview));
    let state = run_all(&prep, &p, &r).await;
    let q = |n: &str| state.nodes[n].quality;
    assert_eq!((state.nodes["n1"].status, q("n1")), (NodeStatus::Done, Some(Quality::Example)));
    assert_eq!((q("n3"), q("n5"), q("n7")), (Some(Quality::Example), Some(Quality::Example), Some(Quality::Example)));
    assert_eq!(q("n6"), Some(Quality::Complete));
    assert_eq!((state.nodes["n2"].status, state.nodes["n4"].status), (NodeStatus::WaitingFile, NodeStatus::Stale));
    assert_eq!((state.nodes["n8"].status, state.nodes["n9"].status), (NodeStatus::NeedsReview, NodeStatus::Stale));
    assert_eq!(prep.tables(&p)[0].quality, Quality::Example);
    let rows = prep.rows(&p, "b_test", "n1", &Tab::Result, 0, 10).await.unwrap();
    assert_eq!((rows.rows[0]["code"].clone(), kind(&rows, "day")), (json!("00123"), ColumnType::Date));

    let mut bad = r.clone();
    bad.nodes.retain(|n| ["n1", "n3"].contains(&n.id.as_str()));
    if let trama_prep::recipe::Spec::Source(s) = &mut bad.nodes[0].spec {
        s.example.as_mut().unwrap().rows[1][2] = json!("many");
    }
    let state = run_all(&prep, &p, &bad).await;
    let e = state.nodes["n1"].error.clone().unwrap();
    assert_eq!(e.code, "type_mismatch", "{e:?}");
    assert_eq!(state.run.unwrap().status, RunStatus::Error);
    assert!(!p.join("datos/fuentes/b_test/n6").exists(), "folders of removed nodes are deleted");
    assert!(prep.tables(&p).is_empty(), "a table whose node was removed is unpublished");
}

#[tokio::test]
async fn large_sources_run_a_sample_pass_first() {
    if !live() {
        return;
    }
    let prep = prep().await;
    let p = project("sample");
    let r = two_sources_recipe(json!({ "main": "trips" }), json!([]));
    loaded_two_sources(&prep, &p, &r, 210_000).await;
    let (on, seen) = recorder();
    let state = prep.run(&p, r.clone(), RunOptions::default(), on).unwrap().wait().await.unwrap();
    assert_eq!(state.run.as_ref().unwrap().status, RunStatus::Done);
    let seen = seen.lock().unwrap().clone();
    let sample_done = seen.iter().find(|s| s.run.as_ref().is_some_and(|r| r.pass == Pass::Sample) && s.nodes["n5"].status == NodeStatus::Done).expect("the sample pass publishes the table");
    assert_eq!(sample_done.nodes["n5"].quality, Some(Quality::Sample));
    assert_eq!(sample_done.nodes["n3"].rows_in, Some(20_000));
    assert_eq!(state.nodes["n5"].quality, Some(Quality::Complete));
    assert_eq!(state.nodes["n3"].rows_in, Some(210_000));
    assert_eq!(prep.tables(&p)[0].quality, Quality::Complete);
    let log: Value = serde_json::from_slice(&std::fs::read(p.join("datos/ejecuciones").join(format!("{}.json", state.run.unwrap().id))).unwrap()).unwrap();
    assert_eq!(log["passes"], json!(["sample", "complete"]));

    let small = run(&prep, &p, &r, RunOptions { nodes: Some(vec!["n3".into()]), sample: Some(false), ..Default::default() }).await;
    assert_eq!(small.run.unwrap().pass, Pass::Complete);
}

#[tokio::test]
async fn a_cancelled_or_dropped_file_load_frees_the_board() {
    if !live() {
        return;
    }
    let prep = prep().await;
    let p = project("load_cancel");
    let r = recipe(vec![file_source("n1", "a")]);
    let csv = write(&p, "trabajo/a.csv", "x\n1\n");
    let cancelled = Cancel::default();
    cancelled.cancel();
    assert_eq!(prep.load_file_with_cancel(&p, &r, "n1", &csv, common::quiet(), &cancelled).await.unwrap_err().code, "cancelled");
    assert!(tokio::time::timeout(Duration::from_millis(1), prep.load_file(&p, &r, "n1", &csv, common::quiet())).await.is_err(), "the load is dropped while it runs");
    prep.load_file(&p, &r, "n1", &csv, common::quiet()).await.unwrap();
}

#[tokio::test]
async fn a_run_can_be_cancelled_and_a_second_run_is_busy() {
    if !live() {
        return;
    }
    let prep = prep().await;
    let p = project("cancel");
    let r = recipe(vec![file_source("n1", "a"), step("n2", "slow", &["n1"], "SELECT sum(hash(i)) AS s FROM range(100000000000) t(i), a", json!({})), table("n3", "slow_table", "n2", json!({}))]);
    let csv = write(&p, "trabajo/a.csv", "x\n1\n");
    prep.load_file(&p, &r, "n1", &csv, common::quiet()).await.unwrap();
    let (on, seen) = recorder();
    let handle = prep.run(&p, r.clone(), RunOptions::default(), on).unwrap();
    for _ in 0..100 {
        if seen.lock().unwrap().iter().any(|s| s.nodes["n2"].status == NodeStatus::Running) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let (on2, _) = recorder();
    assert_eq!(prep.run(&p, r.clone(), RunOptions::default(), on2).err().unwrap().code, "busy");
    assert_eq!(prep.load_file(&p, &r, "n1", &csv, common::quiet()).await.unwrap_err().code, "busy");
    assert_eq!(prep.state(&p, &r).unwrap().run.unwrap().status, RunStatus::Running);
    let started = std::time::Instant::now();
    assert!(prep.cancel(&p, "b_test"));
    let state = handle.wait().await.unwrap();
    assert!(started.elapsed() < Duration::from_secs(5));
    assert_eq!(state.run.unwrap().status, RunStatus::Cancelled);
    assert_eq!((state.nodes["n2"].status, state.nodes["n3"].status), (NodeStatus::Stale, NodeStatus::Stale));
    let leftovers: Vec<_> = std::fs::read_dir(p.join("datos/pasos/b_test/n2")).unwrap().flatten().map(|e| e.file_name()).collect();
    assert!(leftovers.is_empty(), "partial files are removed: {leftovers:?}");
    assert!(!prep.cancel(&p, "b_test"));
    let after = prep.state(&p, &r).unwrap().run.unwrap();
    assert_eq!((after.status, after.finished_at.is_some(), after.current), (RunStatus::Cancelled, true, None));
}

#[tokio::test]
async fn the_last_run_stays_in_the_state_until_the_next_one_starts() {
    if !live() {
        return;
    }
    let prep = prep().await;
    let p = project("last-run");
    let good = recipe(vec![
        file_source("n1", "trips"),
        step("n2", "keyed", &["n1"], "SELECT * FROM trips", json!({ "key": ["trip_id"] })),
        step("n3", "plain", &["n1"], "SELECT * FROM trips", json!({})),
    ]);
    prep.load_file(&p, &good, "n1", &write(&p, "trabajo/trips.csv", &trips_csv(10)), common::quiet()).await.unwrap();
    assert_eq!(prep.state(&p, &good).unwrap().run, None);
    let ended = run_all(&prep, &p, &good).await.run.unwrap();
    let state = prep.state(&p, &good).unwrap();
    let run = state.run.clone().unwrap();
    assert_eq!(run, ended);
    assert_eq!((run.status, run.current.as_deref(), run.order.clone()), (RunStatus::Done, None, vec!["n2".to_string(), "n3".into()]));
    assert!(run.finished_at.as_deref().unwrap() >= run.started_at.as_str());
    let json = serde_json::to_value(&state).unwrap();
    assert_eq!((json["nodes"]["n2"]["rowsLeftOut"].clone(), json["nodes"]["n2"]["duplicates"].clone()), (json!(0), json!(0)));
    assert!(json["nodes"]["n3"].get("rowsLeftOut").is_none() && json["nodes"]["n3"].get("duplicates").is_none());

    let failing = recipe(vec![file_source("n1", "trips"), step("n2", "keyed", &["n1"], "SELECT nothing FROM trips", json!({ "key": ["trip_id"] }))]);
    let (on, _) = recorder();
    let handle = prep.run(&p, failing.clone(), RunOptions::default(), on).unwrap();
    let id = handle.id.clone();
    handle.wait().await.unwrap();
    let run = prep.state(&p, &failing).unwrap().run.unwrap();
    assert_eq!((run.id, run.status), (id, RunStatus::Error));
    assert_eq!(prep.state(&p, &good).unwrap().run.unwrap().status, RunStatus::Error, "one board, one last run");
}

#[tokio::test]
async fn common_mistakes_become_coded_errors() {
    if !live() {
        return;
    }
    let prep = prep().await;
    let p = project("mistakes");
    let cases = [
        ("SELECT * FROM trip", "unknown_input", "\"trip\""),
        ("SELECT distance FROM trips", "unknown_column", "\"distance\""),
        ("SELECT * FROM trips t JOIN (SELECT DATE '2026-01-01' AS d) x ON t.trip_id = x.d", "type_mismatch", "trip_id"),
        ("SELECT 1; DROP TABLE trips", "not_one_select", "more than one"),
        ("ATTACH 'x.db'", "syntax", "syntax"),
    ];
    let csv = write(&p, "trabajo/trips.csv", &trips_csv(5));
    for (code, expected, named) in cases {
        let r = recipe(vec![file_source("n1", "trips"), step("n2", "bad", &["n1"], code, json!({}))]);
        prep.load_file(&p, &r, "n1", &csv, common::quiet()).await.unwrap();
        let state = run_all(&prep, &p, &r).await;
        let e = state.nodes["n2"].error.clone().unwrap_or_else(|| panic!("{code} did not fail: {state:#?}"));
        assert_eq!(e.code, expected, "{code}: {e:?}");
        assert!(e.message.contains(named), "{code}: {e:?}");
        assert_eq!(e.node.as_deref(), Some("n2"));
    }
}

struct FakeQueries;

impl QuerySource for FakeQueries {
    fn export<'a>(&'a self, query: &'a RecipeQuery, target: &'a Path, max_rows: u64, _: &'a Cancel) -> ExportFuture<'a> {
        Box::pin(async move {
            assert_eq!(max_rows, 5_000_000);
            let mut text = String::new();
            for i in 0..3 {
                text.push_str(&json!({ "code": format!("{i:05}"), "amount": 10.25 + i as f64, "at": format!("2026-06-0{}T10:00:00", i + 1) }).to_string());
                text.push('\n');
            }
            std::fs::write(target, text).unwrap();
            Ok(Export { columns: vec![("code".into(), ColumnType::Text), ("amount".into(), ColumnType::Number), ("at".into(), ColumnType::Datetime)], rows: 3, cut: query.text.contains("cut") })
        })
    }
}

#[tokio::test]
async fn query_sources_export_through_the_trait() {
    if !live() {
        return;
    }
    let prep = prep_with(Arc::new(FakeQueries)).await;
    let p = project("query");
    let source = json!({ "id": "n1", "kind": "source", "name": "remote", "inputs": [], "spec": { "name": "remote", "title": "", "origin": { "type": "query", "queryId": "q1" } } });
    let r = recipe_with(vec![source, table("n2", "remote_table", "n1", json!({}))], json!({ "q1": { "connectionId": "c1", "text": "select cut", "parameters": [] } }));
    let state = run_all(&prep, &p, &r).await;
    assert_eq!(state.run.as_ref().unwrap().order, ["n1", "n2"]);
    assert_eq!((state.nodes["n1"].quality, state.nodes["n2"].quality), (Some(Quality::Sample), Some(Quality::Sample)), "a source cut by its limit is a sample");
    let page = prep.rows(&p, "b_test", "n1", &Tab::Result, 0, 10).await.unwrap();
    assert_eq!((page.rows[0]["code"].clone(), page.rows[0]["at"].clone()), (json!("00000"), json!("2026-06-01T10:00:00")));
    assert_eq!((kind(&page, "amount"), kind(&page, "at")), (ColumnType::Number, ColumnType::Datetime));
    let again = run_all(&prep, &p, &r).await;
    assert!(again.run.unwrap().order.is_empty(), "a run does not re-read a loaded source");
    let reloaded = run(&prep, &p, &r, RunOptions { reload: Some(vec!["n1".into()]), ..Default::default() }).await;
    assert_eq!(reloaded.run.unwrap().order, ["n1", "n2"]);
}

#[tokio::test]
async fn project_queries_read_published_tables_with_a_row_cap() {
    if !live() {
        return;
    }
    let prep = prep().await;
    let p = project("project_query");
    let r = two_sources_recipe(json!({}), json!([]));
    loaded_two_sources(&prep, &p, &r, 30).await;
    run_all(&prep, &p, &r).await;
    let c = Cancel::default();
    let t = Duration::from_secs(60);
    let reading = prep.project_query(&p, "select * from Fleet_Totals order by fleet;", 1, t, &c).await.unwrap();
    assert_eq!(reading.rows.rows.len(), 2, "max_rows + 1 rows come back");
    assert_eq!((reading.tables.clone(), reading.quality), (vec!["fleet_totals".to_string()], Some(Quality::Complete)));
    let none = prep.project_query(&p, "select 1 as x", 10, t, &c).await.unwrap();
    assert!(none.tables.is_empty() && none.quality.is_none());
    assert_eq!(prep.project_query(&p, "select * from nope", 10, t, &c).await.unwrap_err().code, "unknown_table");
    assert_eq!(prep.project_query(&p, "select 1; select 2", 10, t, &c).await.unwrap_err().code, "not_one_select");
    let outside = prep.project_query(&p, &format!("select * from read_csv({})", sql(&p.join("trabajo/trips.csv"))), 10, t, &c).await.unwrap_err();
    assert_eq!(outside.code, "not_allowed");
    let key = write(&p, "datos/isla/claves/sobre.key", "no se lee");
    let private = prep.project_query(&p, &format!("select content from read_blob({})", sql(&key)), 10, t, &c).await.unwrap_err();
    assert_eq!(private.code, "not_allowed", "a project query reads only the published tables");
    let schema = prep.project_schema(&p);
    assert_eq!(schema[0].name, "fleet_totals");
    assert_eq!(schema[0].columns.iter().map(|c| (c.name.as_str(), c.kind)).collect::<Vec<_>>(), [("fleet", ColumnType::Text), ("trips", ColumnType::Integer), ("amount", ColumnType::Number)]);
    assert_eq!(schema[0].columns[1].description.as_deref(), Some("Trips of the fleet"));
}

#[tokio::test]
async fn column_profile_has_top_values_bins_and_is_cached() {
    if !live() {
        return;
    }
    let prep = prep().await;
    let p = project("profile");
    let r = recipe(vec![file_source("n1", "trips")]);
    prep.load_file(&p, &r, "n1", &write(&p, "trabajo/t.csv", &trips_csv(100)), common::quiet()).await.unwrap();
    let profile = prep.profile(&p, "b_test", "n1").await.unwrap();
    let amount = profile.iter().find(|c| c.name == "amount").unwrap();
    assert_eq!((amount.rows, amount.complete, amount.min.clone(), amount.max.clone()), (100, 1.0, Some(json!(0.5)), Some(json!(96.5))));
    let bins = amount.bins.as_ref().unwrap();
    assert_eq!(bins.len(), 7);
    assert_eq!(bins.iter().map(|b| b.count).sum::<u64>(), 100);
    let day = profile.iter().find(|c| c.name == "day").unwrap();
    assert_eq!((day.kind, day.bins.as_ref().unwrap().len()), (ColumnType::Date, 7));
    assert_eq!(day.bins.as_ref().unwrap()[0].from, json!("2026-01-01"));
    let fleet = profile.iter().find(|c| c.name == "fleet").unwrap();
    assert_eq!((fleet.distinct, fleet.top.len(), fleet.top[0].value.as_str(), fleet.top[0].count), (3, 3, "F0", 34));
    assert!(fleet.bins.is_none());
    assert!(p.join("datos/fuentes/b_test/n1/perfil.json").is_file());
    assert_eq!(prep.profile(&p, "b_test", "n1").await.unwrap(), profile);

    let r = recipe(vec![file_source("n1", "trips"), file_source("n2", "codes"), table("n3", "codes_table", "n2", json!({}))]);
    let codes: String = std::iter::once("code,half\n".to_string()).chain((0..1716).map(|i| format!("V{i:04},{}\n", i % 858))).collect();
    prep.load_file(&p, &r, "n2", &write(&p, "trabajo/codes.csv", &codes), common::quiet()).await.unwrap();
    run_all(&prep, &p, &r).await;
    let distinct: Vec<u64> = prep.profile(&p, "b_test", "n2").await.unwrap().iter().map(|c| c.distinct).collect();
    assert_eq!(distinct, [1716, 858], "distinct is exact");
    let manifest = prep.tables(&p).into_iter().find(|m| m.name == "codes_table").unwrap();
    assert_eq!(manifest.columns.iter().map(|c| c.distinct).collect::<Vec<_>>(), [1716, 858]);
}

#[tokio::test]
async fn run_refuses_a_recipe_that_breaks_a_rule() {
    if !live() {
        return;
    }
    let prep = prep().await;
    let p = project("rules");
    let r = recipe(vec![file_source("n1", "a"), table("n2", "shared", "n1", json!({}))]);
    prep.load_file(&p, &r, "n1", &write(&p, "trabajo/a.csv", "x\n1\n"), common::quiet()).await.unwrap();
    run_all(&prep, &p, &r).await;
    let query_source = json!({ "id": "n1", "kind": "source", "name": "q", "inputs": [], "spec": { "name": "q", "origin": { "type": "query" } } });
    let cases = [
        (vec![file_source("n1", "Bad")], "bad_name"),
        (vec![file_source("n1", "a"), file_source("n2", "a")], "duplicate_name"),
        (vec![file_source("n0", "s"), step("n1", "a", &["n0", "n2"], "select 1", json!({})), step("n2", "b", &["n1"], "select 1", json!({}))], "cycle"),
        (vec![file_source("n1", "a"), json!({ "id": "n2", "kind": "source", "name": "b", "inputs": ["n1"], "spec": { "name": "b", "origin": { "type": "file" } } })], "source_has_input"),
        (vec![step("n1", "a", &[], "select 1", json!({}))], "step_needs_input"),
        (vec![file_source("n1", "a"), file_source("n2", "b"), json!({ "id": "n3", "kind": "table", "name": "t", "inputs": ["n1", "n2"], "spec": { "name": "t", "description": "" } })], "table_one_input"),
        (vec![file_source("n1", "a"), table("n2", "shared", "n1", json!({}))], "table_name_taken"),
        (vec![file_source("n1", "a"), step("n2", "b", &["n1"], "select 1", json!({ "main": "zzz" }))], "unknown_main"),
        (vec![query_source], "source_needs_query"),
    ];
    for (nodes, code) in cases {
        let mut other = recipe(nodes);
        other.board = "b_other".into();
        let (on, _) = recorder();
        let e = prep.run(&p, other, RunOptions::default(), on).err().unwrap_or_else(|| panic!("{code} was accepted"));
        assert_eq!(e.code, code, "{e:?}");
    }
}

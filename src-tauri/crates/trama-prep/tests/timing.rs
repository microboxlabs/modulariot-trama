//! Timing with a 1,000,000-row CSV: load, a join step, a grouped step, publish.
//! Not part of the default run: `TRAMA_TEST_PREP_ENGINE=1 cargo test -p trama-prep --release --test timing -- --ignored --nocapture`.

mod common;

use common::*;
use serde_json::{json, Value};
use std::time::Instant;
use trama_prep::{RunOptions, RunStatus};

#[tokio::test]
#[ignore]
async fn million_rows() {
    if !live() {
        return;
    }
    let prep = prep().await;
    let p = project("timing");
    let trips = write(&p, "trabajo/trips.csv", &trips_csv(1_000_000));
    let fleets = write(&p, "trabajo/fleets.csv", "fleet,label\nF0,North\nF1,South\nF2,East\n");
    let r = recipe(vec![
        file_source("n1", "trips"),
        file_source("n2", "fleets"),
        step("n3", "joined", &["n1", "n2"], "SELECT t.*, f.label FROM trips t JOIN fleets f USING (fleet)", json!({ "technique": "join", "main": "trips", "key": ["trip_id"] })),
        step("n4", "per_day", &["n3"], "SELECT label, day, count(*) AS trips, sum(amount) AS amount FROM joined GROUP BY label, day", json!({ "technique": "group" })),
        table("n5", "daily_totals", "n4", json!({})),
    ]);
    let t = Instant::now();
    prep.load_file(&p, &r, "n1", &trips, common::quiet()).await.unwrap();
    let load = t.elapsed().as_secs_f64();
    prep.load_file(&p, &r, "n2", &fleets, common::quiet()).await.unwrap();
    for (label, sample) in [("with the sample pass", None), ("complete pass only", Some(false))] {
        let t = Instant::now();
        let state = run(&prep, &p, &r, RunOptions { nodes: Some(vec!["n3".into()]), sample, ..Default::default() }).await;
        let total = t.elapsed().as_secs_f64();
        assert_eq!(state.run.as_ref().unwrap().status, RunStatus::Done, "{state:#?}");
        assert_eq!(state.nodes["n3"].rows_out, Some(1_000_000));
        let log: Value = serde_json::from_slice(&std::fs::read(p.join("datos/ejecuciones").join(format!("{}.json", state.run.unwrap().id))).unwrap()).unwrap();
        println!("run {label}: {total:.2} s");
        for n in log["nodes"].as_array().unwrap() {
            println!("  {} {} {:.2} s, {} rows out", n["pass"].as_str().unwrap(), n["name"].as_str().unwrap(), n["seconds"].as_f64().unwrap(), n["rowsOut"]);
        }
    }
    println!("load of 1,000,000 rows ({} bytes): {load:.2} s", std::fs::metadata(&trips).unwrap().len());
    let t = Instant::now();
    let profile = prep.profile(&p, "b_test", "n3").await.unwrap();
    println!("profile of 1,000,000 rows, {} columns: {:.2} s", profile.len(), t.elapsed().as_secs_f64());
}

/// Profile of a 5,000,000-row, 20-column step result: five integer, five number, five text and five date columns.
#[tokio::test]
#[ignore]
async fn profile_of_five_million_rows() {
    if !live() {
        return;
    }
    let prep = prep().await;
    let p = project("timing-profile");
    let seed = write(&p, "trabajo/seed.csv", "x\n1\n");
    let columns: Vec<String> = (0..5)
        .flat_map(|k| {
            [
                format!("(i * {m}) % {n} AS entero_{k}", m = 7 + k, n = 1_000_003 + k * 10_000),
                format!("((i * {m}) % 100_000) / 7.0 AS numero_{k}", m = 13 + k),
                format!("'cod_' || ((i * {m}) % {n}) AS texto_{k}", m = 31 + k, n = 50_000 * (k + 1)),
                format!("DATE '2020-01-01' + CAST((i * {m}) % 2_000 AS INTEGER) AS dia_{k}", m = 3 + k),
            ]
        })
        .collect();
    let code = format!("SELECT {} FROM range(5_000_000) t(i), (SELECT count(*) FROM seed)", columns.join(", "));
    let r = recipe(vec![file_source("n1", "seed"), step("n2", "grande", &["n1"], &code, json!({}))]);
    prep.load_file(&p, &r, "n1", &seed, common::quiet()).await.unwrap();
    let state = run_all(&prep, &p, &r).await;
    assert_eq!(state.nodes["n2"].rows_out, Some(5_000_000), "{:?}", state.nodes["n2"].error);
    let t = Instant::now();
    let profile = prep.profile(&p, "b_test", "n2").await.unwrap();
    println!("profile of 5,000,000 rows, {} columns: {:.2} s", profile.len(), t.elapsed().as_secs_f64());
}

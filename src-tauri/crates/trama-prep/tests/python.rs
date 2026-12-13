//! Python steps against the real engine and `uv` (`TRAMA_TEST_PREP_ENGINE=1`): approval,
//! the offline run, the macOS sandbox, coded errors, accounting and cancel. The first run
//! downloads `uv`, an interpreter and the pinned wheels into `target/prep-test-cache`.

mod common;

use common::*;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use trama_prep::{code_hash, Approvals, Capabilities, NodeStatus, NoQueries, Prep, PrepState, Quality, Recipe, RunOptions, RunStatus, Tab};

const PYARROW: &str = "# /// script\n# requires-python = \">=3.12\"\n# dependencies = [\"pyarrow==26.0.1\"]\n# ///\n";
const BARE: &str = "# /// script\n# requires-python = \">=3.12\"\n# dependencies = []\n# ///\n";

async fn python_prep() -> Prep {
    let prep = prep().await;
    capabilities().await.install("python", |_| {}).await.expect("uv installs");
    prep
}

fn py(id: &str, name: &str, inputs: &[&str], code: &str, extra: Value) -> Value {
    let mut extra = extra;
    extra.as_object_mut().unwrap().extend([("language".into(), json!("python")), ("technique".into(), json!("program"))]);
    step(id, name, inputs, code, extra)
}

fn code_of(r: &Recipe, node: &str) -> String {
    let n = r.nodes.iter().find(|n| n.id == node).unwrap();
    match &n.spec {
        trama_prep::recipe::Spec::Step(s) => s.code.clone(),
        _ => unreachable!(),
    }
}

fn approve(prep: &Prep, p: &Path, r: &Recipe, node: &str) {
    prep.approve(p, &r.board, node, &code_hash(&code_of(r, node))).unwrap();
}

/// A loaded source `a` and one Python step `n2` reading it, approved.
async fn one_step(prep: &Prep, name: &str, code: &str, csv: &str) -> (std::path::PathBuf, Recipe) {
    let p = project(name);
    let r = recipe(vec![file_source("n1", "a"), py("n2", "programa", &["n1"], code, json!({})), table("n3", "salida_tabla", "n2", json!({}))]);
    let file = write(&p, "trabajo/a.csv", csv);
    prep.load_file(&p, &r, "n1", &file, quiet()).await.unwrap();
    approve(prep, &p, &r, "n2");
    (p, r)
}

fn error_of(state: &PrepState, node: &str) -> (String, String) {
    let e = state.nodes[node].error.clone().unwrap_or_else(|| panic!("{node} has no error: {:?}", state.nodes[node]));
    (e.code, e.message)
}

#[tokio::test]
async fn a_python_step_runs_only_with_its_program_approved() {
    if !live() {
        return;
    }
    let prep = python_prep().await;
    let p = project("py-approval");
    let code = format!("{PYARROW}import pyarrow.parquet as pq, pyarrow.compute as pc\nt = pq.read_table('entrada/viajes.parquet')\nt = t.filter(pc.greater(t['monto'], 10))\npq.write_table(t, 'salida.parquet')\n");
    let mut r = recipe(vec![
        file_source("n1", "viajes"),
        py("n2", "caros", &["n1"], &code, json!({ "key": ["id"] })),
        step("n3", "despues", &["n2"], "SELECT * FROM caros", json!({})),
    ]);
    let file = write(&p, "trabajo/viajes.csv", "id,codigo,monto\n1,007,5\n2,008,20\n3,009,30\n3,009,30\n");
    prep.load_file(&p, &r, "n1", &file, quiet()).await.unwrap();

    let state = run_all(&prep, &p, &r).await;
    assert_eq!((state.nodes["n2"].status, state.nodes["n3"].status), (NodeStatus::NeedsReview, NodeStatus::Stale));
    assert!(!p.join("datos/pasos/b_test/n2").exists());

    prep.approve(&p, "b_test", "n2", &code_hash(&code)).unwrap();
    assert_eq!(prep.state(&p, &r).unwrap().nodes["n2"].status, NodeStatus::Stale);
    let state = run_all(&prep, &p, &r).await;
    let n2 = &state.nodes["n2"];
    assert_eq!((n2.status, n2.rows_in, n2.rows_out, n2.rows_left_out, n2.duplicates), (NodeStatus::Done, Some(4), Some(3), Some(1), Some(1)), "{n2:?}");
    assert_eq!((n2.quality, state.nodes["n3"].status), (Some(Quality::Complete), NodeStatus::Done));
    let rows = prep.rows(&p, "b_test", "n2", &Tab::Result, 0, 10).await.unwrap();
    assert_eq!(rows.rows[0]["codigo"], json!("008"));
    let types: Vec<_> = n2.columns.as_ref().unwrap().iter().map(|c| (c.name.clone(), format!("{:?}", c.kind))).collect();
    assert_eq!(types.len(), 3, "{types:?}");
    assert!(p.join("datos/.tmp").read_dir().map(|d| d.count() == 0).unwrap_or(true), "the working folder is removed");

    if let trama_prep::recipe::Spec::Step(s) = &mut r.nodes[1].spec {
        s.code = s.code.replace("> 10", "> 25").replace("10)", "25)");
    }
    assert_eq!(prep.state(&p, &r).unwrap().nodes["n2"].status, NodeStatus::NeedsReview);
    let state = run_all(&prep, &p, &r).await;
    assert_eq!((state.nodes["n2"].status, state.nodes["n3"].status), (NodeStatus::NeedsReview, NodeStatus::Stale));
}

/// An Apple event to Finder without asking for consent (outside the sandbox: 0, or -1744
/// without consent; denied: -600), and opening a URL of a scheme no app handles (outside the
/// sandbox: -10814; denied: -54).
#[cfg(target_os = "macos")]
const MAC_PROBES: &str = r#"import ctypes
cs = ctypes.cdll.LoadLibrary('/System/Library/Frameworks/CoreServices.framework/CoreServices')
cf = ctypes.cdll.LoadLibrary('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
def fcc(s):
    return int.from_bytes(s.encode(), 'big')
class AEDesc(ctypes.Structure):
    _fields_ = [('descriptorType', ctypes.c_uint32), ('dataHandle', ctypes.c_void_p)]
def appleevent():
    target, event, reply = AEDesc(), AEDesc(), AEDesc()
    bundle = b'com.apple.finder'
    cs.AECreateDesc(fcc('bund'), bundle, len(bundle), ctypes.byref(target))
    cs.AECreateAppleEvent(fcc('aevt'), fcc('ping'), ctypes.byref(target), ctypes.c_int16(-1), ctypes.c_int32(0), ctypes.byref(event))
    return str(cs.AESendMessage(ctypes.byref(event), ctypes.byref(reply), ctypes.c_int32(3 | 0x20000), ctypes.c_long(120)))
def lsopen():
    cf.CFURLCreateWithBytes.restype = ctypes.c_void_p
    cf.CFURLCreateWithBytes.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32, ctypes.c_void_p]
    cs.LSOpenCFURLRef.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    url = b'esquemainventado://x'
    return str(cs.LSOpenCFURLRef(cf.CFURLCreateWithBytes(None, url, len(url), 0x08000100, None), None))
"#;

#[cfg(target_os = "macos")]
#[tokio::test]
async fn the_program_runs_without_network_or_access_outside_its_folder() {
    if !live() {
        return;
    }
    let prep = python_prep().await;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    let p = project("py-sandbox");
    let outside = p.join("trabajo").join("escrito-por-el-programa.txt");
    let secret = write(&p, "trabajo/privado.txt", "contenido inventado");
    let code = format!(
        "{PYARROW}import os, socket, subprocess, pyarrow as pa, pyarrow.parquet as pq\n\
         def probe(f):\n    try:\n        f()\n        return 'ok'\n    except Exception as e:\n        return type(e).__name__\n\
         {MAC_PROBES}\
         res = {{\n\
         'socket': probe(lambda: socket.create_connection(('127.0.0.1', {port}), timeout=3)),\n\
         'write': probe(lambda: open({outside:?}, 'w').write('x')),\n\
         'read': probe(lambda: open({secret:?}).read()),\n\
         'exec': probe(lambda: subprocess.run(['/usr/bin/true'], check=True)),\n\
         'appleevent': appleevent(),\n\
         'lsopen': lsopen(),\n\
         'env': str(len(os.environ)),\n\
         'cwd': str(os.path.isfile('paso.py')),\n\
         'input': str(pq.read_table('entrada/a.parquet').num_rows),\n\
         }}\n\
         pq.write_table(pa.table({{'prueba': list(res), 'resultado': list(res.values())}}), 'salida.parquet')\n",
        outside = outside.to_string_lossy(),
        secret = secret.to_string_lossy(),
    );
    let r = recipe(vec![file_source("n1", "a"), py("n2", "sondas", &["n1"], &code, json!({}))]);
    let file = write(&p, "trabajo/a.csv", "x\n1\n2\n");
    prep.load_file(&p, &r, "n1", &file, quiet()).await.unwrap();
    approve(&prep, &p, &r, "n2");
    let state = run_all(&prep, &p, &r).await;
    assert_eq!(state.nodes["n2"].status, NodeStatus::Done, "{:?}", state.nodes["n2"].error);
    let rows = prep.rows(&p, "b_test", "n2", &Tab::Result, 0, 10).await.unwrap();
    let got: std::collections::BTreeMap<String, String> = rows.rows.iter().map(|r| (r["prueba"].as_str().unwrap().into(), r["resultado"].as_str().unwrap().into())).collect();
    assert_eq!(got["socket"], "PermissionError");
    assert_eq!(got["write"], "PermissionError");
    assert_eq!(got["read"], "PermissionError");
    assert_eq!(got["exec"], "PermissionError");
    assert_eq!((got["appleevent"].as_str(), got["lsopen"].as_str()), ("-600", "-54"));
    assert_eq!((got["input"].as_str(), got["cwd"].as_str()), ("2", "True"));
    assert!(got["env"].parse::<u32>().unwrap() <= 3, "the environment is nearly empty: {}", got["env"]);
    assert!(!outside.exists());
    assert!(listener.accept().is_err(), "no connection reached the listener");
}

#[tokio::test]
async fn program_mistakes_become_coded_errors() {
    if !live() {
        return;
    }
    let prep = python_prep().await;
    let cases = [
        ("no_output", format!("{BARE}print('nada')\n")),
        ("unknown_input", format!("{PYARROW}import pyarrow.parquet as pq\npq.read_table('entrada/tarifas.parquet')\n")),
        ("python_error", format!("{BARE}def f():\n    raise ValueError('monto negativo en la fila 3')\nf()\n")),
        ("unpinned_dependency", "# /// script\n# dependencies = [\"pyarrow>=20\"]\n# ///\nprint(1)\n".to_string()),
        ("no_wheel", "# /// script\n# requires-python = \">=3.12\"\n# dependencies = [\"docopt==0.6.2\"]\n# ///\nprint(1)\n".to_string()),
        ("no_header", "import sys\n".to_string()),
    ];
    for (code, program) in cases {
        let (p, r) = one_step(&prep, &format!("py-{code}"), &program, "x\n1\n").await;
        let state = run_all(&prep, &p, &r).await;
        assert_eq!((state.nodes["n2"].status, state.nodes["n3"].status), (NodeStatus::Error, NodeStatus::Stale), "{code}");
        let (got, message) = error_of(&state, "n2");
        assert_eq!(got, code, "{message}");
        match code {
            "unknown_input" => assert!(message.contains("tarifas") && message.contains("(a)"), "{message}"),
            "python_error" => assert!(message.ends_with("ValueError: monto negativo en la fila 3"), "{message}"),
            "unpinned_dependency" => assert!(message.contains("pyarrow>=20"), "{message}"),
            "no_wheel" => assert!(message.contains("docopt"), "{message}"),
            _ => {}
        }
    }
}

#[tokio::test]
async fn an_approved_step_without_python_fails_with_python_missing() {
    if !live() {
        return;
    }
    let caps = capabilities().await;
    let dir = cache().join(format!("sin-python-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let engine = caps.binary("engine").unwrap();
    let engine_dir = engine.parent().unwrap().parent().unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(engine_dir, dir.join("engine")).unwrap();
    #[cfg(windows)]
    std::os::windows::fs::symlink_dir(engine_dir, dir.join("engine")).unwrap();
    let prep = Prep::new(Arc::new(Capabilities::new(&dir)), Arc::new(NoQueries), Arc::new(Approvals::new(dir.join("aprobaciones.json"))));
    let (p, r) = one_step(&prep, "py-missing", &format!("{BARE}print(1)\n"), "x\n1\n").await;
    let state = run_all(&prep, &p, &r).await;
    assert_eq!(error_of(&state, "n2").0, "python_missing");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn cancelling_a_run_kills_the_program() {
    if !live() {
        return;
    }
    let prep = python_prep().await;
    let (p, r) = one_step(&prep, "py-cancel", &format!("{BARE}import os, time\nopen('pid.tmp', 'w').write(str(os.getpid()))\nos.rename('pid.tmp', 'pid')\ntime.sleep(120)\n"), "x\n1\n").await;
    let handle = prep.run(&p, r.clone(), RunOptions::default(), quiet()).unwrap();
    let mut pid = None;
    for _ in 0..1200 {
        pid = std::fs::read_dir(p.join("datos/.tmp")).ok().into_iter().flatten().flatten().find_map(|d| std::fs::read_to_string(d.path().join("pid")).ok());
        if pid.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let pid = pid.expect("the program started");
    let started = std::time::Instant::now();
    assert!(prep.cancel(&p, "b_test"));
    let state = handle.wait().await.unwrap();
    assert!(started.elapsed() < Duration::from_secs(5));
    assert_eq!((state.run.unwrap().status, state.nodes["n2"].status), (RunStatus::Cancelled, NodeStatus::Stale));
    #[cfg(unix)]
    {
        let pid = pid.trim();
        let alive = || async move { tokio::process::Command::new("kill").args(["-0", pid]).stderr(std::process::Stdio::null()).status().await.unwrap().success() };
        for _ in 0..50 {
            if !alive().await {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(!alive().await, "the program was killed");
    }
}

/// The program the agent reference shows, unchanged.
const REFERENCE_PROGRAM: &str = r#"# /// script
# requires-python = ">=3.12"
# dependencies = ["pyarrow==26.0.1"]
# ///
import pyarrow.compute as pc
import pyarrow.parquet as pq

viajes = pq.read_table("entrada/viajes.parquet")
toneladas = pc.divide(viajes["kilos"], 1000.0)
pq.write_table(viajes.append_column("toneladas", toneladas), "salida.parquet")
"#;

#[tokio::test]
async fn the_reference_program_runs() {
    if !live() {
        return;
    }
    let prep = python_prep().await;
    let p = project("py-reference");
    let r = recipe(vec![file_source("n1", "viajes"), py("n2", "viajes_en_toneladas", &["n1"], REFERENCE_PROGRAM, json!({ "key": ["viaje_id"] }))]);
    let file = write(&p, "trabajo/viajes.csv", "viaje_id,kilos\nV001,24300\nV002,22100\n");
    prep.load_file(&p, &r, "n1", &file, quiet()).await.unwrap();
    approve(&prep, &p, &r, "n2");
    let state = run_all(&prep, &p, &r).await;
    assert_eq!((state.nodes["n2"].status, state.nodes["n2"].rows_out, state.nodes["n2"].rows_left_out), (NodeStatus::Done, Some(2), Some(0)), "{:?}", state.nodes["n2"].error);
    let rows = prep.rows(&p, "b_test", "n2", &Tab::Result, 0, 10).await.unwrap();
    assert_eq!(rows.rows[0]["toneladas"], json!(24.3));
}

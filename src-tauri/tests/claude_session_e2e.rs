//! End to end with the real `claude` on this machine and the running Trama app:
//! `cargo test --test claude_session_e2e -- --ignored --nocapture`.
//! Starts Claude Code in a PTY inside a throwaway folder with Trama's session settings
//! (hooks + MCP permission) and a session-scoped MCP config, sends nothing else, and waits
//! for the Stop hook. Changes no global Claude configuration.

use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use trama_lib::sessions::{launch, Mode};

#[test]
#[ignore = "runs the real claude CLI against the running Trama app"]
fn claude_session_reports_hooks_and_final_text() {
    let exe = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/debug/trama");
    assert!(exe.is_file(), "build the app first");
    let base = std::env::temp_dir().join(format!("trama-e2e-{}", std::process::id()));
    let project = base.join("proyecto");
    let session = base.join("session");
    std::fs::create_dir_all(&project).unwrap();
    let marker = format!("Hola desde la sesión {}", std::process::id());
    let prompt = format!(
        "Use the Trama MCP tools only. Call board_get on the open board (board_list tells you which), then one board_patch that adds a single note with the text \"{marker}\" at x 0, y -400. Then reply with exactly: listo"
    );
    let l = launch(trama_lib::apps::AppId::ClaudeCode, &exe, &session, "E2E", Some(&prompt), Mode::New).unwrap();
    println!("command: {} {:?}", l.program.display(), l.args);

    let pty = native_pty_system().openpty(PtySize { rows: 40, cols: 120, pixel_width: 0, pixel_height: 0 }).unwrap();
    let mut cmd = CommandBuilder::new(&l.program);
    cmd.args(&l.args);
    cmd.cwd(&project);
    cmd.env("TERM", "xterm-256color");
    cmd.env("PATH", std::env::var("PATH").unwrap_or_default());
    let mut child = pty.slave.spawn_command(cmd).unwrap();
    drop(pty.slave);
    let mut reader = pty.master.try_clone_reader().unwrap();
    let mut writer = pty.master.take_writer().unwrap();
    let screen = Arc::new(Mutex::new(String::new()));
    let s2 = screen.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 {
                break;
            }
            s2.lock().unwrap().push_str(&String::from_utf8_lossy(&buf[..n]));
        }
    });

    let log = session.join("events.jsonl");
    let start = Instant::now();
    let mut trusted = false;
    let mut stop = None;
    while start.elapsed() < Duration::from_secs(240) {
        std::thread::sleep(Duration::from_millis(500));
        let text = screen.lock().unwrap().clone();
        // The person would answer this in Trama's session panel; the test stands in for them.
        if !trusted && text.contains("trust") && text.contains("Enter") {
            // the highlighted choice is "No, exit"; move to "Yes, I trust this folder"
            writer.write_all(b"\x1b[B").unwrap();
            writer.flush().unwrap();
            std::thread::sleep(Duration::from_millis(300));
            writer.write_all(b"\r").unwrap();
            writer.flush().unwrap();
            trusted = true;
            println!("answered the folder trust prompt");
        }
        if let Ok(Some(status)) = child.try_wait() {
            println!("claude exited early: {status:?}");
            break;
        }
        if let Ok(events) = std::fs::read_to_string(&log) {
            if let Some(line) = events.lines().find(|l| l.contains("\"event\":\"Stop\"")) {
                stop = Some(line.to_string());
                break;
            }
        }
    }
    let events = std::fs::read_to_string(&log).unwrap_or_default();
    println!("hook events:");
    for l in events.lines() {
        println!("  {l}");
    }
    let _ = child.kill();
    let _ = child.wait();
    let stop = stop.unwrap_or_else(|| panic!("no Stop event; screen tail:\n{}", &screen.lock().unwrap()[..].chars().rev().take(2000).collect::<String>().chars().rev().collect::<String>()));
    assert!(events.contains("\"event\":\"SessionStart\""));
    assert!(events.contains("\"event\":\"UserPromptSubmit\""));
    assert!(events.contains("mcp__trama__board_patch"));
    let stop: serde_json::Value = serde_json::from_str(&stop).unwrap();
    let text = stop["finalText"].as_str().unwrap_or_else(|| panic!("no final text: {stop}"));
    println!("final text: {text}");
    assert!(text.to_lowercase().contains("listo"), "{text}");
    println!("MARKER {marker}");
    let _ = std::fs::remove_dir_all(&base);
}

const BLUE_PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAgElEQVR4nNXOQREAIAzAsFINqEM7YhCxB9coyNrnUiZxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEufvwNQDc7oBynspkAkAAAAASUVORK5CYII=";

/// Sends a prompt with an image and a CSV attached, referenced the way Trama's composer does
/// for Claude Code, and checks that the answer could only come from reading both.
#[test]
#[ignore = "runs the real claude CLI"]
fn claude_reads_attached_image_and_csv() {
    use base64::Engine;
    let exe = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/debug/trama");
    let base = std::env::temp_dir().join(format!("trama-e2e-att-{}", std::process::id()));
    let project = base.join("proyecto");
    let session = base.join("session");
    let att = project.join("adjuntos/2026-11-28");
    std::fs::create_dir_all(&att).unwrap();
    std::fs::write(att.join("ventas Q4.csv"), "mes,ventas\noct,120\nnov,340\ndic,215\n").unwrap();
    std::fs::write(att.join("color.png"), base64::engine::general_purpose::STANDARD.decode(BLUE_PNG).unwrap()).unwrap();
    // Same shape as src/session/references.ts withAttachments for claude-code.
    let prompt = "Mira los adjuntos. Responde en una sola línea con el formato SUMA=<total de la columna ventas>; COLOR=<color dominante de la imagen en español>. No uses ninguna herramienta de Trama.\n\nAdjuntos (en la carpeta del proyecto):\n- archivo: @adjuntos/2026-11-28/ventas\\ Q4.csv\n- imagen: ./adjuntos/2026-11-28/color.png";
    let l = launch(trama_lib::apps::AppId::ClaudeCode, &exe, &session, "E2E", Some(prompt), Mode::New).unwrap();
    let pty = native_pty_system().openpty(PtySize { rows: 40, cols: 120, pixel_width: 0, pixel_height: 0 }).unwrap();
    let mut cmd = CommandBuilder::new(&l.program);
    cmd.args(&l.args);
    cmd.cwd(&project);
    cmd.env("TERM", "xterm-256color");
    cmd.env("PATH", std::env::var("PATH").unwrap_or_default());
    let mut child = pty.slave.spawn_command(cmd).unwrap();
    drop(pty.slave);
    let mut reader = pty.master.try_clone_reader().unwrap();
    let mut writer = pty.master.take_writer().unwrap();
    let screen = Arc::new(Mutex::new(String::new()));
    let s2 = screen.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 {
                break;
            }
            s2.lock().unwrap().push_str(&String::from_utf8_lossy(&buf[..n]));
        }
    });
    let log = session.join("events.jsonl");
    let start = Instant::now();
    let mut trusted = false;
    let mut stop = None;
    while start.elapsed() < Duration::from_secs(240) {
        std::thread::sleep(Duration::from_millis(500));
        let text = screen.lock().unwrap().clone();
        if !trusted && text.contains("trust") && text.contains("Enter") {
            writer.write_all(b"\x1b[B").unwrap();
            writer.flush().unwrap();
            std::thread::sleep(Duration::from_millis(300));
            writer.write_all(b"\r").unwrap();
            writer.flush().unwrap();
            trusted = true;
        }
        if let Ok(Some(_)) = child.try_wait() {
            break;
        }
        if let Ok(events) = std::fs::read_to_string(&log) {
            if let Some(line) = events.lines().find(|l| l.contains("\"event\":\"Stop\"")) {
                stop = Some(line.to_string());
                break;
            }
        }
    }
    let events = std::fs::read_to_string(&log).unwrap_or_default();
    let tools: Vec<String> = events
        .lines()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
        .filter_map(|v| v["tool"].as_str().map(str::to_string))
        .collect();
    println!("tools used: {tools:?}");
    let _ = child.kill();
    let _ = child.wait();
    let stop: serde_json::Value = serde_json::from_str(&stop.expect("no Stop event")).unwrap();
    let text = stop["finalText"].as_str().unwrap_or_default().to_lowercase();
    println!("final text: {text}");
    assert!(text.contains("675"), "sum of the CSV: {text}");
    assert!(text.contains("azul"), "image colour: {text}");
    let _ = std::fs::remove_dir_all(&base);
}

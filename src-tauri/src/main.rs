#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("mcp") => std::process::exit(trama_lib::mcp::bridge::run()),
        #[cfg(debug_assertions)]
        Some("demo-connections") => std::process::exit(trama_lib::demo::run(args.get(2).map(String::as_str))),
        Some("statusline") => std::process::exit(trama_lib::sessions::run_status_line()),
        Some("hook") => std::process::exit(trama_lib::sessions::run_hook(
            args.get(2).map(String::as_str).unwrap_or(""),
            args.get(3).map(String::as_str),
        )),
        _ => {}
    }
    trama_lib::run()
}

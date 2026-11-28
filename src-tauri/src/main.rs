#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if std::env::args().nth(1).as_deref() == Some("mcp") {
        std::process::exit(trama_lib::mcp::bridge::run());
    }
    trama_lib::run()
}

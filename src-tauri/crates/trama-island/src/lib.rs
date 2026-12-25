//! Trama island: runs recipes on the schedule of a plan from the platform, sends the findings
//! of their controls and the reports of their runs, and serves the queries of shared boards.
//! See README.md.

pub mod agent;
pub mod config;
pub mod events;
pub mod findings;
pub mod identity;
pub mod install;
pub mod installed;
pub mod opamp;
pub mod outbox;
pub mod plan;
pub mod run;
pub mod runner;
pub mod schedule;
pub mod seal;
pub mod source;
pub mod sse;
pub mod verify;

pub use config::Config;
pub use run::{log_path, state_path, Island, Report};
pub use runner::{query_log_path, Exit, Runner};

const CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// An HTTP client of the island. Proxies come from `HTTPS_PROXY` and `NO_PROXY`.
pub fn http_client() -> Result<reqwest::Client, String> {
    static TLS: std::sync::Once = std::sync::Once::new();
    TLS.call_once(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
    reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("No se pudo crear el cliente HTTP: {e}"))
}

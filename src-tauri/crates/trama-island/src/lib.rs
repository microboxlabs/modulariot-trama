//! Trama island: runs recipes unattended on a schedule and sends the findings of their
//! controls to ModularIoT, and serves the queries of shared boards as a runner. See README.md.

pub mod config;
pub mod events;
pub mod findings;
pub mod identity;
pub mod installed;
pub mod opamp;
pub mod outbox;
pub mod plan;
pub mod run;
pub mod schedule;
pub mod seal;
pub mod serve;
pub mod source;
pub mod sse;
pub mod verify;

pub use config::Config;
pub use run::{log_path, state_path, Island, Report};
pub use serve::{query_log_path, Exit, Runner};

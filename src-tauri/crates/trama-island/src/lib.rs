//! Trama island: runs recipes unattended on a schedule and sends the findings of their
//! controls to ModularIoT. See README.md.

pub mod config;
pub mod events;
pub mod findings;
pub mod installed;
pub mod run;
pub mod source;
pub mod sse;
pub mod verify;

pub use config::Config;
pub use run::{log_path, state_path, Island, Report};

//! Data preparation engine: downloaded capabilities, a locked-down DuckDB runner,
//! recipes of sources, SQL steps and published tables, and the reads the app and
//! the project connection make. No Tauri dependency; state changes go to a callback.

pub mod approvals;
pub mod capability;
pub mod checks;
pub mod engine;
pub mod error;
pub mod files;
pub mod layout;
pub mod prep;
pub mod project;
pub mod python;
pub mod read;
pub mod recipe;
pub mod run;
pub mod source;
pub mod sqltext;
pub mod types;
pub mod usage;

pub use approvals::{code_hash, Approvals};
pub use capability::{Capabilities, Capability, Progress};
pub use engine::{Cancel, Engine};
pub use error::{Error, Result};
pub use prep::{OnState, Prep, RunHandle, RunOptions};
pub use read::Tab;
pub use recipe::{Recipe, RecipeQuery};
pub use source::{Export, ExportFuture, NoQueries, QuerySource};
pub use types::*;
pub use usage::{usage, Usage};

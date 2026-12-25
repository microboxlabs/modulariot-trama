//! Recipes: the `recetas/<id>/` packages of the repository, embedded at
//! build time, their validation (Contract 4), and their expansion into a trama-prep
//! recipe and board_patch operations.

mod expand;
pub mod manifest;
mod package;
pub mod params;
mod problem;
pub mod template;
pub mod validate;

pub use expand::{board_id, node_id, query_id, Bindings, QUERY_EVERY_S, QUERY_TIMEOUT_S};
pub use manifest::{Control, Expected, ExpectedTable, ExpectedValue, Manifest, Parameter, ParameterType, Severity, Source, Step, System, Table};
pub use package::Package;
pub use problem::Problem;
pub use template::BoardTemplate;
pub use validate::check_catalog;

use std::collections::HashSet;
use std::sync::OnceLock;

mod embedded {
    include!(concat!(env!("OUT_DIR"), "/embedded.rs"));
}

struct Catalog {
    packages: Vec<Package>,
    problems: Vec<Problem>,
}

fn embedded_catalog() -> &'static Catalog {
    static CATALOG: OnceLock<Catalog> = OnceLock::new();
    CATALOG.get_or_init(|| {
        let mut packages = Vec::new();
        let mut problems = Vec::new();
        for (folder, files) in embedded::EMBEDDED {
            let files = files.iter().map(|(path, text)| (path.to_string(), text.to_string())).collect();
            match Package::from_files(*folder, files) {
                Ok(p) => packages.push(p),
                Err(mut found) => problems.append(&mut found),
            }
        }
        problems.extend(check_catalog(&packages));
        let broken: HashSet<&str> = problems.iter().map(|p| p.recipe.as_str()).collect();
        let packages = packages.into_iter().filter(|p| !broken.contains(p.id())).collect();
        Catalog { packages, problems }
    })
}

/// The embedded packages that pass validation.
pub fn catalog() -> &'static [Package] {
    &embedded_catalog().packages
}

pub fn package(id: &str) -> Option<&'static Package> {
    catalog().iter().find(|p| p.id() == id)
}

/// Problems of the embedded packages; a package with any is left out of `catalog()`.
pub fn problems() -> &'static [Problem] {
    &embedded_catalog().problems
}

#[cfg(test)]
mod tests;

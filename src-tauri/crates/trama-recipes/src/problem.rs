use serde::Serialize;
use std::fmt;

/// A rule a recipe or its bindings break: the recipe, the file and the field, as
/// `steps[2].inputs[0]`, with a stable snake_case code and an English message.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Problem {
    pub recipe: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub file: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub field: String,
    pub code: String,
    pub message: String,
}

impl Problem {
    pub fn new(recipe: &str, file: &str, field: impl Into<String>, code: &str, message: impl Into<String>) -> Self {
        Self { recipe: recipe.into(), file: file.into(), field: field.into(), code: code.into(), message: message.into() }
    }
}

impl fmt::Display for Problem {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let place = match (self.file.is_empty(), self.field.is_empty()) {
            (true, true) => String::new(),
            (true, false) => format!(" {}", self.field),
            (false, true) => format!("/{}", self.file),
            (false, false) => format!("/{} {}", self.file, self.field),
        };
        write!(f, "{}{place}: {} ({})", self.recipe, self.message, self.code)
    }
}

impl std::error::Error for Problem {}

/// Collects the problems of one recipe.
pub(crate) struct Report<'a> {
    pub recipe: &'a str,
    pub out: Vec<Problem>,
}

impl<'a> Report<'a> {
    pub fn new(recipe: &'a str) -> Self {
        Self { recipe, out: Vec::new() }
    }

    pub fn add(&mut self, file: &str, field: impl Into<String>, code: &str, message: impl Into<String>) {
        self.out.push(Problem::new(self.recipe, file, field, code, message));
    }
}

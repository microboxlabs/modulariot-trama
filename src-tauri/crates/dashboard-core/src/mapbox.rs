//! Mapbox connections hold a public access token that the app's map
//! webview needs. Secret tokens never pass, since the webview would hold them.

use crate::credentials::CredentialInput;
use crate::error::{Error, ErrorKind, Stage};

/// The style JSON a test fetches; also the stored target of a Mapbox connection.
pub const TEST_URL: &str = "https://api.mapbox.com/styles/v1/mapbox/streets-v12";
pub const TOKEN_PARAM: &str = "access_token";

/// Why `input` cannot be a Mapbox token, or `None`.
pub fn token_problem(input: &CredentialInput) -> Option<&'static str> {
    let CredentialInput::ApiKeyQuery { param, value } = input else {
        return Some("A Mapbox connection takes an API key credential sent as access_token");
    };
    if param != TOKEN_PARAM {
        return Some("A Mapbox token goes in the access_token parameter");
    }
    let token = value.trim();
    if token.starts_with("sk.") {
        return Some("Mapbox secret tokens (sk.…) are refused: the map runs in the app window, which may only hold a public token (pk.…)");
    }
    if !token.starts_with("pk.") {
        return Some("A Mapbox public token starts with pk.");
    }
    None
}

pub fn check(input: &CredentialInput) -> Result<(), Error> {
    match token_problem(input) {
        Some(p) => Err(Error::new(ErrorKind::Invalid, p).at(Stage::Credential)),
        None => Ok(()),
    }
}

/// The public token of `input`, when it is one.
pub fn public_token(input: &CredentialInput) -> Option<String> {
    match input {
        CredentialInput::ApiKeyQuery { value, .. } if token_problem(input).is_none() => Some(value.trim().to_string()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(param: &str, value: &str) -> CredentialInput {
        CredentialInput::ApiKeyQuery { param: param.into(), value: value.into() }
    }

    #[test]
    fn takes_public_tokens_only() {
        assert_eq!(token_problem(&key("access_token", "pk.abc.def")), None);
        assert_eq!(public_token(&key("access_token", " pk.abc.def ")).as_deref(), Some("pk.abc.def"));
        let secret = token_problem(&key("access_token", "sk.abc.def")).unwrap();
        assert!(secret.contains("sk."), "{secret}");
        assert!(public_token(&key("access_token", "sk.abc.def")).is_none());
        assert!(token_problem(&key("access_token", "abc")).is_some());
        assert!(token_problem(&key("apikey", "pk.abc")).is_some());
        assert!(token_problem(&CredentialInput::Bearer { token: "pk.abc".into() }).is_some());
    }
}

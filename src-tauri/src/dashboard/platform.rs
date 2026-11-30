//! The ModularIoT session as the native side holds it: in memory only, set by
//! the app window when the person signs in, switches organisation or signs out.

use dashboard_core::platform::{self, Session};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;

/// What the window sends. Without `apiBase` the app has no platform and the connection does not exist.
#[derive(Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionInput {
    #[serde(default)]
    pub api_base: Option<String>,
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default)]
    pub organization: Option<String>,
    #[serde(default)]
    pub organization_name: Option<String>,
    /// The sign-in ended because the token expired.
    #[serde(default)]
    pub expired: bool,
}

/// `signed_in`, `expired` or `none`.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SessionState {
    SignedIn,
    Expired,
    None,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionView {
    pub state: SessionState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub organization: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub organization_name: Option<String>,
}

#[derive(Clone, Default)]
struct Held {
    api_base: Option<String>,
    session: Option<Session>,
    organization: Option<String>,
    organization_name: Option<String>,
    expired: bool,
}

#[derive(Default)]
pub struct Platform(Mutex<Held>);

impl Platform {
    fn held(&self) -> std::sync::MutexGuard<'_, Held> {
        self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Replaces the session. A token or organisation that cannot be used leaves the connection without a session.
    pub fn set(&self, input: SessionInput) -> Result<(), String> {
        let api_base = match input.api_base.as_deref().map(str::trim).filter(|b| !b.is_empty()) {
            Some(b) => Some(platform::api_base(b).map_err(|e| e.message)?.to_string()),
            None => None,
        };
        let organization = input.organization.filter(|o| platform::is_organization(o));
        let session = match (&api_base, input.token.as_deref(), organization.as_deref()) {
            (Some(b), Some(t), Some(o)) => Some(Session::new(b, t, o).map_err(|e| e.message)?),
            _ => None,
        };
        let name = input.organization_name.map(|n| n.chars().take(200).collect());
        *self.held() = Held { expired: input.expired && session.is_none(), api_base, session, organization, organization_name: name };
        Ok(())
    }

    pub fn configured(&self) -> bool {
        self.held().api_base.is_some()
    }

    pub fn session(&self) -> Option<Session> {
        self.held().session.clone()
    }

    /// The active organisation slug, `None` when signed out. Board query keys of the connection name it.
    pub fn organization(&self) -> Option<String> {
        let h = self.held();
        h.session.as_ref().map(|s| s.organization().to_string())
    }

    /// The platform refused the token: runs stop until the window sends a new one.
    pub fn expire(&self, token_of: &Session) {
        let mut h = self.held();
        if h.session.as_ref() == Some(token_of) {
            h.session = None;
            h.expired = true;
        }
    }

    /// The organisation root without the token, for lists; empty without a platform.
    pub fn target(&self) -> String {
        let h = self.held();
        match (&h.api_base, &h.organization) {
            (Some(b), Some(o)) => platform::api_base(b).map(|u| platform::organization_root(&u, o).to_string()).unwrap_or_default(),
            (Some(b), None) => b.clone(),
            _ => String::new(),
        }
    }

    pub fn view(&self) -> Option<SessionView> {
        let h = self.held();
        h.api_base.as_ref()?;
        let state = match (&h.session, h.expired) {
            (Some(_), _) => SessionState::SignedIn,
            (None, true) => SessionState::Expired,
            (None, false) => SessionState::None,
        };
        let signed = h.session.is_some();
        Some(SessionView {
            state,
            organization: h.organization.clone().filter(|_| signed),
            organization_name: h.organization_name.clone().filter(|_| signed),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(token: Option<&str>, org: Option<&str>) -> SessionInput {
        SessionInput { api_base: Some("https://api.example.com".into()), token: token.map(Into::into), organization: org.map(Into::into), organization_name: Some("Flota Norte".into()), expired: false }
    }

    #[test]
    fn holds_one_session_and_reports_its_state() {
        let p = Platform::default();
        assert!(!p.configured());
        assert_eq!(p.view(), None);
        p.set(input(Some("t"), Some("norte"))).unwrap();
        assert_eq!(p.view().unwrap().state, SessionState::SignedIn);
        assert_eq!(p.organization().as_deref(), Some("norte"));
        assert_eq!(p.target(), "https://api.example.com/api/v1/orgs/norte");
        let s = p.session().unwrap();
        p.expire(&s);
        assert_eq!(p.view().unwrap().state, SessionState::Expired);
        assert_eq!(p.organization(), None);
        p.set(input(None, None)).unwrap();
        assert_eq!(p.view().unwrap().state, SessionState::None);
        assert!(p.set(SessionInput { api_base: Some("http://api.example.com".into()), ..input(Some("t"), Some("o")) }).is_err());
        p.set(input(Some("t"), Some("../x"))).unwrap();
        assert!(p.session().is_none(), "a bad slug is no organisation");
    }
}

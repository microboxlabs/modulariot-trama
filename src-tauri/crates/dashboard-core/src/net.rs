use reqwest::Url;
use std::net::{Ipv4Addr, Ipv6Addr};
use url::Host;

/// A literal loopback address or `localhost`. Other names resolve through DNS.
pub fn is_loopback(url: &Url) -> bool {
    match url.host() {
        Some(Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        Some(Host::Ipv4(ip)) => ip.octets()[0] == 127,
        Some(Host::Ipv6(ip)) => ip == Ipv6Addr::LOCALHOST || ip.to_ipv4_mapped() == Some(Ipv4Addr::LOCALHOST),
        None => false,
    }
}

/// Why `raw` cannot be a datasource URL, or `None`: https unless loopback,
/// no `user:password@`, no fragment.
pub fn secure_url_problem(raw: &str, what: &str) -> Option<String> {
    let Ok(url) = Url::parse(raw) else {
        return Some(format!("\"{raw}\" is not a URL"));
    };
    if url.scheme() != "https" && !(url.scheme() == "http" && is_loopback(&url)) {
        return Some(format!(
            "{what} must use https (got \"{}://\"). Anyone able to answer it decides who this server lets in.",
            url.scheme()
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Some(format!(
            "{what} carries credentials in the URL. Take the \"user:password@\" out and supply the secret as a credential."
        ));
    }
    if url.fragment().is_some() {
        return Some(format!("{what} has a fragment, which is never sent with a request. Move it into the path or the query."));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn problem(raw: &str) -> bool {
        secure_url_problem(raw, "A target").is_some()
    }

    #[test]
    fn https_or_loopback_only() {
        assert!(!problem("https://data.example.com/rest/v1"));
        assert!(!problem("http://127.0.0.1:3000/"));
        assert!(!problem("http://localhost:3000/"));
        assert!(!problem("http://[::1]:3000/"));
        assert!(problem("http://data.example.com/"));
        assert!(problem("http://127.attacker.example/"));
        assert!(problem("ftp://127.0.0.1/"));
        assert!(problem("not a url"));
    }

    #[test]
    fn no_userinfo_or_fragment() {
        assert!(problem("https://u:p@data.example.com/"));
        assert!(problem("https://u@data.example.com/"));
        assert!(problem("https://data.example.com/#x"));
        let message = secure_url_problem("https://user:hunter2@data.example.com/", "A target").unwrap();
        assert!(!message.contains("hunter2"));
    }
}

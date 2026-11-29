use crate::error::{Error, ErrorKind, Stage};
use reqwest::Url;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;
use url::Host;

/// Whether a store may connect to an address. `None` on a store: any address.
pub type AddressPolicy = Arc<dyn Fn(IpAddr) -> bool + Send + Sync>;

/// Not loopback, private, link-local, shared (CGNAT), unspecified, broadcast,
/// multicast or documentation space, in IPv4 or IPv6, IPv4-mapped included.
pub fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, c, _] = v4.octets();
            !(v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.is_multicast()
                || v4.is_documentation()
                || a == 0
                || (a == 100 && (64..128).contains(&b))
                || (a == 192 && b == 0 && c == 0)
                || (a == 198 && (b == 18 || b == 19))
                || a >= 240)
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_public(IpAddr::V4(v4));
            }
            let first = v6.segments()[0];
            !(v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (first & 0xfe00) == 0xfc00
                || (first & 0xffc0) == 0xfe80
                || first == 0x2001 && v6.segments()[1] == 0x0db8
                || first == 0x0064 && v6.segments()[1] == 0xff9b)
        }
    }
}

fn refused() -> Error {
    Error::new(ErrorKind::Invalid, "The host resolves to an address this server does not connect to").at(Stage::Dns)
}

/// Resolves `host` and refuses it when any of its addresses fails `policy`.
pub async fn check_host(policy: &AddressPolicy, host: &str, port: u16, timeout: Duration) -> Result<(), Error> {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let dns = |m: &str| Error::new(ErrorKind::Upstream, m).at(Stage::Dns);
    let addrs: Vec<SocketAddr> = match tokio::time::timeout(timeout, tokio::net::lookup_host((host, port))).await {
        Err(_) => return Err(dns("The host name did not resolve in time")),
        Ok(Err(_)) => return Err(dns("The host name does not resolve")),
        Ok(Ok(a)) => a.collect(),
    };
    if addrs.is_empty() {
        return Err(dns("The host name has no address"));
    }
    if addrs.iter().any(|a| !policy(a.ip())) {
        return Err(refused());
    }
    Ok(())
}

/// The host and port of a URL, for `check_host`.
pub fn url_host(raw: &str) -> Option<(String, u16)> {
    let url = Url::parse(raw).ok()?;
    Some((url.host_str()?.to_string(), url.port_or_known_default()?))
}

/// Resolves names for HTTP requests and keeps only addresses `policy` allows,
/// so a name cannot change to a refused address between check and connect.
pub(crate) struct PolicyResolver(pub AddressPolicy);

impl reqwest::dns::Resolve for PolicyResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let policy = self.0.clone();
        Box::pin(async move {
            let found = tokio::net::lookup_host((name.as_str(), 0)).await?;
            let allowed: Vec<SocketAddr> = found.filter(|a| policy(a.ip())).collect();
            if allowed.is_empty() {
                return Err(Box::new(refused()) as Box<dyn std::error::Error + Send + Sync>);
            }
            Ok(Box::new(allowed.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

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
    fn public_addresses_only() {
        for ip in ["8.8.8.8", "2606:4700::1111", "::ffff:8.8.8.8"] {
            assert!(is_public(ip.parse().unwrap()), "{ip}");
        }
        for ip in ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "255.255.255.255", "224.0.0.1"] {
            assert!(!is_public(ip.parse().unwrap()), "{ip}");
        }
    }

    #[tokio::test]
    async fn check_host_refuses_names_that_resolve_to_refused_addresses() {
        let policy: AddressPolicy = Arc::new(is_public);
        let e = check_host(&policy, "localhost", 5432, Duration::from_secs(2)).await.unwrap_err();
        assert_eq!(e.stage, Some(Stage::Dns));
        assert!(check_host(&policy, "127.0.0.1", 5432, Duration::from_secs(2)).await.is_err());
        let open: AddressPolicy = Arc::new(|_| true);
        assert!(check_host(&open, "127.0.0.1", 5432, Duration::from_secs(2)).await.is_ok());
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

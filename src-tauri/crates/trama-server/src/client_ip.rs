//! The client address for rate limits: the peer, or the right-most untrusted `X-Forwarded-For`
//! entry when the peer is a trusted proxy.

use axum::http::{HeaderMap, Request};
use ipnet::IpNet;
use std::net::{IpAddr, SocketAddr};
use tower_governor::key_extractor::{KeyExtractor, PeerIpKeyExtractor};
use tower_governor::GovernorError;

#[derive(Clone, Debug, Default)]
pub struct Proxies {
    nets: Vec<IpNet>,
    hops: usize,
}

fn entry(raw: &str) -> Option<IpAddr> {
    let t = raw.trim();
    t.parse::<IpAddr>().ok().or_else(|| t.parse::<SocketAddr>().ok().map(|s| s.ip()))
}

impl Proxies {
    pub fn new(nets: Vec<IpNet>, hops: u8) -> Self {
        Self { nets, hops: usize::from(hops.max(1)) }
    }

    fn trusted(&self, ip: IpAddr) -> bool {
        let ip = match ip {
            IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(ip, IpAddr::V4),
            v4 => v4,
        };
        self.nets.iter().any(|n| n.contains(&ip))
    }

    pub fn client(&self, peer: IpAddr, headers: &HeaderMap) -> IpAddr {
        if !self.trusted(peer) {
            return peer;
        }
        let mut entries = Vec::new();
        for value in headers.get_all("x-forwarded-for") {
            let Ok(text) = value.to_str() else { return peer };
            for part in text.split(',') {
                match entry(part) {
                    Some(ip) => entries.push(ip),
                    None => return peer,
                }
            }
        }
        let mut proxies = 1;
        let mut last = peer;
        for ip in entries.into_iter().rev() {
            if proxies < self.hops || self.trusted(ip) {
                proxies += 1;
                last = ip;
                continue;
            }
            return ip;
        }
        last
    }
}

impl KeyExtractor for Proxies {
    type Key = IpAddr;

    fn extract<T>(&self, req: &Request<T>) -> Result<IpAddr, GovernorError> {
        let peer = PeerIpKeyExtractor.extract(req)?;
        Ok(self.client(peer, req.headers()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    fn xff(values: &[&str]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for v in values {
            h.append("x-forwarded-for", v.parse().unwrap());
        }
        h
    }

    #[test]
    fn the_header_counts_only_from_a_trusted_proxy() {
        let none = Proxies::new(Vec::new(), 1);
        assert_eq!(none.client(ip("198.51.100.7"), &xff(&["203.0.113.9"])), ip("198.51.100.7"), "no proxies configured");
        let p = Proxies::new(vec!["10.0.0.0/8".parse().unwrap()], 1);
        assert_eq!(p.client(ip("198.51.100.7"), &xff(&["203.0.113.9"])), ip("198.51.100.7"), "the peer is not a proxy");
        assert_eq!(p.client(ip("10.1.2.3"), &HeaderMap::new()), ip("10.1.2.3"));
    }

    #[test]
    fn the_right_most_untrusted_entry_wins_over_forged_ones() {
        let p = Proxies::new(vec!["10.0.0.0/8".parse().unwrap()], 1);
        let peer = ip("10.1.2.3");
        assert_eq!(p.client(peer, &xff(&["1.1.1.1, 203.0.113.9"])), ip("203.0.113.9"));
        assert_eq!(p.client(peer, &xff(&["1.1.1.1", "203.0.113.9, 10.4.4.4"])), ip("203.0.113.9"), "trusted entries and repeated headers");
        assert_eq!(p.client(peer, &xff(&["203.0.113.9:4711"])), ip("203.0.113.9"));
        assert_eq!(p.client(peer, &xff(&["[2001:db8::1]:443"])), ip("2001:db8::1"));
        assert_eq!(p.client(peer, &xff(&["garbage, 203.0.113.9"])), peer, "an unreadable header is ignored");
        assert_eq!(p.client(peer, &xff(&["10.9.9.9"])), ip("10.9.9.9"), "only proxies: the left-most of them");
        assert_eq!(p.client(ip("::ffff:10.1.2.3"), &xff(&["203.0.113.9"])), ip("203.0.113.9"), "IPv4-mapped peer");
    }

    #[test]
    fn hops_skip_proxies_outside_the_ranges() {
        let p = Proxies::new(vec!["10.0.0.0/8".parse().unwrap()], 2);
        assert_eq!(p.client(ip("10.1.2.3"), &xff(&["1.1.1.1, 203.0.113.9, 198.51.100.20"])), ip("203.0.113.9"));
    }
}

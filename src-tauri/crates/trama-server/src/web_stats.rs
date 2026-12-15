//! Counts of the public site, written as log lines with target `trama_web`: page views, installer
//! downloads, new beta requests and newsletter subscriptions. Each line carries the event, a closed
//! origin, the blog article that led to it and, for downloads, the system and package. Nothing about
//! the visitor is written. See SHARING.md, Site statistics.

use crate::App;
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::Response;

/// Keeps a search or referral origin from the landing page to the download or the beta form.
pub const COOKIE: &str = "trama_origin";
/// Keeps the last blog article read, for the download, beta request or subscription that follows.
pub const ARTICLE_COOKIE: &str = "trama_article";
const COOKIE_SECONDS: u32 = 1800;

/// Words in the user agent of crawlers, link previews, monitors and scripted clients.
const ROBOTS: [&str; 12] = ["bot", "crawl", "spider", "slurp", "headless", "preview", "facebookexternalhit", "lighthouse", "monitor", "python", "curl", "wget"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Origin {
    Google,
    Bing,
    Referral,
    Direct,
}

impl Origin {
    pub fn as_str(self) -> &'static str {
        match self {
            Origin::Google => "google",
            Origin::Bing => "bing",
            Origin::Referral => "referral",
            Origin::Direct => "direct",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "google" => Some(Origin::Google),
            "bing" => Some(Origin::Bing),
            "referral" => Some(Origin::Referral),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Page {
    Home,
    Download,
    Telemetry,
    Blog,
    Article,
    Newsletter,
}

impl Page {
    /// The site page served at `rel`, a path relative to the site folder.
    pub fn of(rel: &str) -> Option<Self> {
        match rel {
            "download.html" => Some(Page::Download),
            "telemetry.html" => Some(Page::Telemetry),
            _ => None,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Page::Home => "home",
            Page::Download => "download",
            Page::Telemetry => "telemetry",
            Page::Blog => "blog",
            Page::Article => "article",
            Page::Newsletter => "newsletter",
        }
    }
}

/// System and package of an installer file name; `None` for updater archives, signatures and indexes.
pub fn installer(name: &str) -> Option<(&'static str, &'static str)> {
    const INSTALLERS: [(&str, &str, &str); 6] = [
        (".dmg", "macos", "dmg"),
        ("-setup.exe", "windows", "exe"),
        (".msi", "windows", "msi"),
        (".AppImage", "linux", "appimage"),
        (".deb", "linux", "deb"),
        (".rpm", "linux", "rpm"),
    ];
    INSTALLERS.iter().find(|(ending, _, _)| name.ends_with(ending)).map(|(_, system, package)| (*system, *package))
}

fn header_text<'a>(headers: &'a HeaderMap, name: &str) -> &'a str {
    headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or("").trim()
}

pub(crate) fn allows_tracking(headers: &HeaderMap) -> bool {
    header_text(headers, "dnt") != "1" && header_text(headers, "sec-gpc") != "1"
}

fn browser(headers: &HeaderMap) -> bool {
    let text = |name: &str| header_text(headers, name).to_ascii_lowercase();
    if !allows_tracking(headers) {
        return false;
    }
    if ["sec-purpose", "purpose", "x-moz"].iter().any(|h| text(h).contains("prefetch")) {
        return false;
    }
    let agent = text(header::USER_AGENT.as_str());
    agent.starts_with("mozilla/") && !ROBOTS.iter().any(|w| agent.contains(w))
}

fn visitor(method: &Method, headers: &HeaderMap) -> bool {
    method == Method::GET && browser(headers)
}

fn authority(url: &reqwest::Url) -> Option<String> {
    let host = url.host_str()?.to_ascii_lowercase();
    Some(match url.port() {
        Some(p) => format!("{host}:{p}"),
        None => host,
    })
}

/// The origin the Referer names; `None` when there is none or it is this site.
fn from_referer(app: &App, headers: &HeaderMap) -> Option<Origin> {
    let referer = reqwest::Url::parse(headers.get(header::REFERER)?.to_str().ok()?).ok()?;
    let from = authority(&referer)?;
    let host = headers.get(header::HOST).and_then(|v| v.to_str().ok()).map(str::to_ascii_lowercase);
    let public = reqwest::Url::parse(&app.config.public_base_url).ok().and_then(|u| authority(&u));
    if host.as_deref() == Some(from.as_str()) || public.as_deref() == Some(from.as_str()) {
        return None;
    }
    let host = referer.host_str()?.to_ascii_lowercase();
    Some(if (referer.scheme() == "android-app" && host == "com.google.android.googlequicksearchbox") || google(&host) {
        Origin::Google
    } else if host == "bing.com" || host.ends_with(".bing.com") {
        Origin::Bing
    } else {
        Origin::Referral
    })
}

/// `google.<tld>`, `google.com.<cc>` or `google.co.<cc>`, with or without subdomains.
fn google(host: &str) -> bool {
    let country = |l: &str| l.len() == 2 && l.bytes().all(|b| b.is_ascii_lowercase());
    let labels: Vec<&str> = host.split('.').collect();
    let Some(at) = labels.iter().rposition(|l| *l == "google") else { return false };
    match &labels[at + 1..] {
        [tld] => *tld == "com" || country(tld),
        [second, cc] => matches!(*second, "com" | "co") && country(cc),
        _ => false,
    }
}

fn cookie<'a>(headers: &'a HeaderMap, wanted: &str) -> Option<&'a str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find(|(name, _)| *name == wanted)
        .map(|(_, value)| value)
}

fn from_cookie(headers: &HeaderMap) -> Option<Origin> {
    cookie(headers, COOKIE).and_then(Origin::parse)
}

/// The article the attribution cookie names, when it is an article of the active blog release.
pub fn article(app: &App, headers: &HeaderMap) -> Option<String> {
    let slug = cookie(headers, ARTICLE_COOKIE)?;
    app.blog.as_ref().filter(|b| b.article_exists(slug)).map(|_| slug.to_string())
}

fn set_cookie(app: &App, res: &mut Response, name: &str, value: &str) {
    let secure = if app.config.public_base_url.starts_with("https://") { "; Secure" } else { "" };
    if let Ok(v) = HeaderValue::from_str(&format!("{name}={value}; Max-Age={COOKIE_SECONDS}; Path=/; HttpOnly; SameSite=Lax{secure}")) {
        let h = res.headers_mut();
        h.append(header::SET_COOKIE, v);
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-cache"));
    }
}

pub fn origin(app: &App, headers: &HeaderMap) -> Origin {
    from_referer(app, headers).or_else(|| from_cookie(headers)).unwrap_or(Origin::Direct)
}

/// Logs a view of a site page. A visit from outside the site sets the origin cookie; an article sets the article cookie.
pub fn page_view(app: &App, method: &Method, headers: &HeaderMap, page: Page, article: Option<&str>, res: &mut Response) {
    let status = res.status();
    if !(status == StatusCode::OK || status == StatusCode::NOT_MODIFIED) || !visitor(method, headers) {
        return;
    }
    let external = from_referer(app, headers);
    let origin = external.or_else(|| from_cookie(headers)).unwrap_or(Origin::Direct);
    tracing::info!(target: "trama_web", web_event = "page_view", origin = origin.as_str(), page = page.as_str(), article, "web event");
    if let Some(o) = external {
        set_cookie(app, res, COOKIE, o.as_str());
    }
    if let Some(slug) = article {
        set_cookie(app, res, ARTICLE_COOKIE, slug);
    }
}

/// Logs the start of an installer download: a full `200` answer to a browser, never a range or a revalidation.
pub fn download_start(app: &App, method: &Method, headers: &HeaderMap, name: &str, status: StatusCode) {
    let Some((system, package)) = installer(name) else { return };
    if status != StatusCode::OK || headers.contains_key(header::RANGE) || !visitor(method, headers) {
        return;
    }
    let origin = origin(app, headers);
    let article = article(app, headers);
    tracing::info!(target: "trama_web", web_event = "download_start", origin = origin.as_str(), platform = system, package, article, "web event");
}

/// Logs a beta request that was stored for the first time.
pub fn beta_request(app: &App, headers: &HeaderMap) {
    if !browser(headers) {
        return;
    }
    let origin = origin(app, headers);
    let article = article(app, headers);
    tracing::info!(target: "trama_web", web_event = "beta_request", origin = origin.as_str(), article, "web event");
}

/// Where a newsletter request came from, kept with the pending subscription until it is confirmed.
/// `None` when the browser does not allow counting.
pub fn attribution(app: &App, headers: &HeaderMap) -> Option<(Origin, Option<String>)> {
    browser(headers).then(|| (origin(app, headers), article(app, headers)))
}

/// Logs a newsletter address asked for the first time, or confirmed, with the attribution of its request.
pub fn newsletter(event: &'static str, origin: &str, article: Option<&str>) {
    tracing::info!(target: "trama_web", web_event = event, origin, article, "web event");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installers_are_the_six_packages_only() {
        assert_eq!(installer("Trama_0.1.2_universal.dmg"), Some(("macos", "dmg")));
        assert_eq!(installer("Trama_0.1.2_x64-setup.exe"), Some(("windows", "exe")));
        assert_eq!(installer("Trama_0.1.2_x64_en-US.msi"), Some(("windows", "msi")));
        assert_eq!(installer("Trama_0.1.2_amd64.AppImage"), Some(("linux", "appimage")));
        assert_eq!(installer("Trama_0.1.2_amd64.deb"), Some(("linux", "deb")));
        assert_eq!(installer("Trama_0.1.2_x86_64.rpm"), Some(("linux", "rpm")));
        for other in ["Trama_0.1.2_universal.app.tar.gz", "Trama_0.1.2_x64-setup.exe.sig", "latest.json", "SHA256SUMS.txt", "notes.md", "Trama.zip"] {
            assert_eq!(installer(other), None, "{other}");
        }
    }

    fn agent(ua: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(header::USER_AGENT, HeaderValue::from_str(ua).unwrap());
        h
    }

    #[test]
    fn visitors_are_browser_gets() {
        let browser = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
        assert!(visitor(&Method::GET, &agent(browser)));
        assert!(!visitor(&Method::HEAD, &agent(browser)));
        let mut prefetch = agent(browser);
        prefetch.insert("sec-purpose", HeaderValue::from_static("prefetch;prerender"));
        assert!(!visitor(&Method::GET, &prefetch));
        for robot in [
            "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
            "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0 Safari/537.36",
            "facebookexternalhit/1.1",
            "tauri-updater/2.14.1",
            "curl/8.5.0",
            "python-requests/2.32",
            "",
        ] {
            assert!(!visitor(&Method::GET, &agent(robot)), "{robot}");
        }
    }

    #[test]
    fn search_engines_are_their_own_domains_only() {
        for host in ["google.com", "www.google.com", "google.cl", "www.google.cl", "www.google.com.ar", "www.google.co.uk", "news.google.com"] {
            assert!(google(host), "{host}");
        }
        for host in ["google.example.org", "www.google.example.org", "notgoogle.com", "google.com.evil.example", "google", "example.com"] {
            assert!(!google(host), "{host}");
        }
    }

    #[test]
    fn dnt_and_gpc_turn_counting_off() {
        let browser_agent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
        for (name, value) in [("dnt", "1"), ("sec-gpc", "1")] {
            let mut h = agent(browser_agent);
            h.insert(name, HeaderValue::from_static(value));
            assert!(!browser(&h), "{name}");
        }
        let mut h = agent(browser_agent);
        h.insert("dnt", HeaderValue::from_static("0"));
        assert!(browser(&h));
    }

    #[test]
    fn the_cookie_holds_only_a_known_origin() {
        let mut h = HeaderMap::new();
        h.insert(header::COOKIE, HeaderValue::from_static("a=1; trama_origin=bing"));
        assert_eq!(from_cookie(&h), Some(Origin::Bing));
        for bad in ["trama_origin=direct", "trama_origin=GOOGLE", "trama_origin=x", "other=google"] {
            h.insert(header::COOKIE, HeaderValue::from_static(bad));
            assert_eq!(from_cookie(&h), None, "{bad}");
        }
    }
}

//! Findings of the controls and the island state: what is open, since when, and which
//! events ModularIoT has not received yet.

use chrono::{DateTime, SubsecRound, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use trama_recipes::Control;

pub const OPENED: &str = "trama.hallazgo.abierto";
pub const CLOSED: &str = "trama.hallazgo.cerrado";
pub const SCOPE_KIND: &str = "trama_control";
const FORMAT: u32 = 1;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Finding {
    pub recipe: String,
    pub control: String,
    pub key: String,
    /// RFC 3339 UTC time of the run that opened it.
    pub opened_at: String,
    pub row: Map<String, Value>,
    pub message: String,
    pub severity: String,
    /// ModularIoT accepted its open event.
    pub announced: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Closed {
    pub finding: Finding,
    pub closed_at: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub format: u32,
    /// By `<recipe>/<control>/<key>`.
    pub open: BTreeMap<String, Finding>,
    /// Closed findings whose close event ModularIoT has not accepted yet.
    pub closing: Vec<Closed>,
    /// Time of the last run; each run takes a later second, so a finding that opens again
    /// never repeats an `eventKey`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run: Option<DateTime<Utc>>,
}

impl Default for State {
    fn default() -> Self {
        State { format: FORMAT, open: BTreeMap::new(), closing: Vec::new(), last_run: None }
    }
}

impl State {
    pub fn load(path: &Path) -> Result<State, String> {
        match std::fs::read_to_string(path) {
            Ok(text) => serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(State::default()),
            Err(e) => Err(format!("{}: {e}", path.display())),
        }
    }

    /// Writes a temporary file next to `path` and renames it over `path`.
    pub fn save(&self, path: &Path) -> Result<(), String> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        }
        let tmp = path.with_extension(format!("json.tmp-{}", std::process::id()));
        let text = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        std::fs::write(&tmp, text).map_err(|e| format!("{}: {e}", tmp.display()))?;
        std::fs::rename(&tmp, path).map_err(|e| format!("{}: {e}", path.display()))
    }

    /// `now` in whole seconds, one second after the last run when that is not earlier.
    pub fn next_run(&mut self, now: DateTime<Utc>) -> DateTime<Utc> {
        let now = now.trunc_subsecs(0);
        let at = match self.last_run {
            Some(last) if last >= now => last + chrono::Duration::seconds(1),
            _ => now,
        };
        self.last_run = Some(at);
        at
    }

    pub fn open_count(&self, recipe: &str) -> usize {
        self.open.values().filter(|f| f.recipe == recipe).count()
    }
}

/// A value as the text of a key or a message: text as is, null empty, a whole number
/// without decimals, the rest as JSON.
pub(crate) fn text(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => match n.as_f64() {
            Some(f) if n.is_f64() && f.fract() == 0.0 && f.abs() < 1e15 => format!("{f:.0}"),
            _ => n.to_string(),
        },
        Some(other) => other.to_string(),
    }
}

/// The key columns' values, `|` between them; `%`, `|` and `/` are escaped.
pub fn finding_key(columns: &[String], row: &Map<String, Value>) -> String {
    columns.iter().map(|c| text(row.get(c)).replace('%', "%25").replace('|', "%7C").replace('/', "%2F")).collect::<Vec<_>>().join("|")
}

/// A number as a Chilean reader writes it: `,` before decimals and `.` between thousands from
/// five digits on, so years and four-digit counts stay as they are.
fn spanish(v: Option<&Value>) -> String {
    let raw = text(v);
    if !matches!(v, Some(Value::Number(_))) || raw.contains(['e', 'E']) {
        return raw;
    }
    let (int, frac) = raw.split_once('.').unwrap_or((&raw, ""));
    let (sign, digits) = int.strip_prefix('-').map_or(("", int), |d| ("-", d));
    let mut grouped = String::with_capacity(digits.len() + digits.len() / 3);
    for (i, ch) in digits.chars().enumerate() {
        if digits.len() > 4 && i > 0 && (digits.len() - i) % 3 == 0 {
            grouped.push('.');
        }
        grouped.push(ch);
    }
    if frac.is_empty() { format!("{sign}{grouped}") } else { format!("{sign}{grouped},{frac}") }
}

/// `{column}` replaced by the row's value, numbers in Spanish; an unknown column stays as written.
pub fn message(template: &str, row: &Map<String, Value>) -> String {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(at) = rest.find('{') {
        out.push_str(&rest[..at]);
        let after = &rest[at + 1..];
        match after.find('}').map(|end| (&after[..end], end)) {
            Some((name, end)) if row.contains_key(name) => {
                out.push_str(&spanish(row.get(name)));
                rest = &after[end + 1..];
            }
            _ => {
                out.push('{');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// Updates `state` with the rows of one control. A row not open yet opens at `now`; an
/// open finding without its row closes at `now`, unless `cut` says the rows are incomplete.
/// A finding that closes before ModularIoT heard of it is dropped without events.
pub fn apply(state: &mut State, recipe: &str, control: &Control, rows: &[Map<String, Value>], cut: bool, now: &str) {
    let prefix = format!("{recipe}/{}/", control.id);
    let current: BTreeMap<String, &Map<String, Value>> = rows.iter().map(|r| (finding_key(&control.key, r), r)).collect();
    if !cut {
        let gone: Vec<String> = state.open.keys().filter(|k| k.strip_prefix(&prefix).is_some_and(|key| !current.contains_key(key))).cloned().collect();
        for id in gone {
            if let Some(f) = state.open.remove(&id) {
                if f.announced {
                    state.closing.push(Closed { finding: f, closed_at: now.to_string() });
                }
            }
        }
    }
    for (key, row) in current {
        let id = format!("{prefix}{key}");
        let text = message(&control.message, row);
        match state.open.get_mut(&id) {
            Some(f) => {
                f.row = row.clone();
                f.message = text;
            }
            None => {
                let f = Finding {
                    recipe: recipe.into(),
                    control: control.id.clone(),
                    key,
                    opened_at: now.into(),
                    row: row.clone(),
                    message: text,
                    severity: control.severity.as_str().into(),
                    announced: false,
                };
                state.open.insert(id, f);
            }
        }
    }
}

/// One POST body for ModularIoT.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    pub event_type: String,
    pub scope_kind: String,
    pub scope_key: String,
    pub event_key: String,
    pub context: Value,
}

fn event_key(f: &Finding, closed: bool) -> String {
    format!("{}/{}/{}/{}/{}", f.recipe, f.control, f.key, f.opened_at, if closed { "cerrado" } else { "abierto" })
}

fn event(f: &Finding, closed_at: Option<&str>, project: &str) -> Event {
    let kind = if closed_at.is_some() { CLOSED } else { OPENED };
    let mut context = json!({
        "receta": f.recipe,
        "control": f.control,
        "hallazgo": f.row,
        "mensaje": f.message,
        "severidad": f.severity,
        "proyecto": project,
        "abierto_en": f.opened_at,
    });
    if let Some(at) = closed_at {
        context["cerrado_en"] = json!(at);
    }
    Event {
        event_type: kind.into(),
        scope_kind: SCOPE_KIND.into(),
        scope_key: format!("{}/{}", f.recipe, f.control),
        event_key: event_key(f, closed_at.is_some()),
        context,
    }
}

/// The events ModularIoT has not accepted: closes first, then opens.
pub fn pending(state: &State, project: &str) -> Vec<Event> {
    let closes = state.closing.iter().map(|c| event(&c.finding, Some(&c.closed_at), project));
    let opens = state.open.values().filter(|f| !f.announced).map(|f| event(f, None, project));
    closes.chain(opens).collect()
}

/// Records that ModularIoT accepted the events with these keys.
pub fn settle(state: &mut State, sent: &HashSet<String>) {
    state.closing.retain(|c| !sent.contains(&event_key(&c.finding, true)));
    for f in state.open.values_mut() {
        if sent.contains(&event_key(f, false)) {
            f.announced = true;
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn message_writes_numbers_in_spanish() {
        let row = serde_json::json!({"otif": 61.2, "monto": 52664000, "anio": 2026, "pedido": "2108755", "baja": -12345.5})
            .as_object()
            .cloned()
            .unwrap();
        assert_eq!(
            super::message("{pedido}: {otif} % · {monto} · {anio} · {baja}", &row),
            "2108755: 61,2 % · 52.664.000 · 2026 · -12.345,5"
        );
    }

    use super::*;
    use trama_recipes::Severity;

    fn control() -> Control {
        Control {
            id: "stock-bajo".into(),
            title: "Stock bajo".into(),
            says: "Productos bajo el mínimo.".into(),
            severity: Severity::Aviso,
            sql: "select producto, stock from isla_stock".into(),
            key: vec!["producto".into()],
            message: "El producto {producto} tiene {stock} unidades {otro}.".into(),
            labels: Map::new(),
        }
    }

    fn row(producto: &str, stock: i64) -> Map<String, Value> {
        json!({ "producto": producto, "stock": stock }).as_object().unwrap().clone()
    }

    fn sent(events: &[Event]) -> HashSet<String> {
        events.iter().map(|e| e.event_key.clone()).collect()
    }

    fn send_all(state: &mut State) -> Vec<Event> {
        let events = pending(state, "Bodega");
        settle(state, &sent(&events));
        events
    }

    #[test]
    fn open_close_and_open_again_give_three_distinct_event_keys() {
        let mut state = State::default();
        let c = control();
        apply(&mut state, "isla-demo", &c, &[row("P-1/a", 2)], false, "2026-12-23T10:00:00Z");
        let opened = send_all(&mut state);
        assert_eq!(opened.len(), 1);
        assert_eq!(opened[0].event_key, "isla-demo/stock-bajo/P-1%2Fa/2026-12-23T10:00:00Z/abierto");
        assert_eq!(opened[0].scope_key, "isla-demo/stock-bajo");
        assert_eq!(opened[0].context["mensaje"], "El producto P-1/a tiene 2 unidades {otro}.");
        assert_eq!(opened[0].context["hallazgo"], json!({ "producto": "P-1/a", "stock": 2 }));
        assert!(opened[0].context.get("cerrado_en").is_none());
        apply(&mut state, "isla-demo", &c, &[row("P-1/a", 1)], false, "2026-12-23T10:15:00Z");
        assert!(pending(&state, "Bodega").is_empty(), "a finding still open sends nothing");
        apply(&mut state, "isla-demo", &c, &[], false, "2026-12-23T10:30:00Z");
        let closed = send_all(&mut state);
        assert_eq!(closed.len(), 1);
        assert_eq!(closed[0].event_type, CLOSED);
        assert_eq!(closed[0].event_key, "isla-demo/stock-bajo/P-1%2Fa/2026-12-23T10:00:00Z/cerrado");
        assert_eq!(closed[0].context["abierto_en"], "2026-12-23T10:00:00Z");
        assert_eq!(closed[0].context["cerrado_en"], "2026-12-23T10:30:00Z");
        assert_eq!(closed[0].context["hallazgo"]["stock"], 1);
        apply(&mut state, "isla-demo", &c, &[row("P-1/a", 0)], false, "2026-12-23T10:45:00Z");
        let again = send_all(&mut state);
        assert_eq!(again[0].event_key, "isla-demo/stock-bajo/P-1%2Fa/2026-12-23T10:45:00Z/abierto");
        let keys: std::collections::HashSet<&str> = [&opened[0], &closed[0], &again[0]].iter().map(|e| e.event_key.as_str()).collect();
        assert_eq!(keys.len(), 3);
        assert!(pending(&state, "Bodega").is_empty());
    }

    #[test]
    fn each_run_takes_a_later_second() {
        let mut state = State::default();
        let t = |s: &str| DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc);
        assert_eq!(state.next_run(t("2026-12-23T10:00:00.700Z")), t("2026-12-23T10:00:00Z"));
        assert_eq!(state.next_run(t("2026-12-23T10:00:00.900Z")), t("2026-12-23T10:00:01Z"));
        assert_eq!(state.next_run(t("2026-12-23T09:59:00Z")), t("2026-12-23T10:00:02Z"));
        assert_eq!(state.next_run(t("2026-12-23T10:05:00Z")), t("2026-12-23T10:05:00Z"));
    }

    #[test]
    fn unsent_events_stay_pending_with_the_same_keys() {
        let mut state = State::default();
        let c = control();
        apply(&mut state, "isla-demo", &c, &[row("A", 1), row("B", 2)], false, "2026-12-23T10:00:00Z");
        let first = pending(&state, "Bodega");
        settle(&mut state, &sent(&first[..1]));
        apply(&mut state, "isla-demo", &c, &[row("A", 1), row("B", 2)], false, "2026-12-23T10:15:00Z");
        let retry = pending(&state, "Bodega");
        assert_eq!(retry, vec![first[1].clone()], "B is sent again with its first key");
        apply(&mut state, "isla-demo", &c, &[], false, "2026-12-23T10:30:00Z");
        let after = pending(&state, "Bodega");
        assert_eq!(after.len(), 1, "B closed before it was announced: no events; A closes");
        assert_eq!(after[0].event_key, "isla-demo/stock-bajo/A/2026-12-23T10:00:00Z/cerrado");
    }

    #[test]
    fn incomplete_rows_close_nothing_and_keys_join_columns() {
        let mut state = State::default();
        let mut c = control();
        apply(&mut state, "r", &c, &[row("A", 1), row("B", 2)], false, "t1");
        let all = pending(&state, "p");
        settle(&mut state, &sent(&all));
        apply(&mut state, "r", &c, &[row("A", 1)], true, "t2");
        assert_eq!(state.open.len(), 2);
        assert!(state.closing.is_empty());
        c.key = vec!["producto".into(), "stock".into()];
        assert_eq!(finding_key(&c.key, &row("A|1", 5)), "A%7C1|5");
        let amounts = json!({ "monto": 1261824000.0, "tasa": 0.25, "nada": null, "ok": true }).as_object().unwrap().clone();
        assert_eq!(message("{monto} {tasa} [{nada}] {ok}", &amounts), "1.261.824.000 0,25 [] true");
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("isla/estado.json");
        state.save(&path).unwrap();
        assert_eq!(State::load(&path).unwrap(), state);
        assert_eq!(State::load(&path.with_file_name("otro.json")).unwrap(), State::default());
    }
}

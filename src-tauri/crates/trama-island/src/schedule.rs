//! When each recipe of the plan runs: `every` an interval counted from the start of its last
//! run, or `at` local times of a time zone. `agenda.json` keeps what already ran.

use crate::plan::Plan;
use jiff::civil::{Date, Time};
use jiff::tz::TimeZone;
use jiff::{SignedDuration, Timestamp};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

pub const MIN_EVERY: SignedDuration = SignedDuration::from_mins(5);
pub const MAX_EVERY: SignedDuration = SignedDuration::from_hours(30 * 24);
pub const MAX_TIMES: usize = 24;
/// How long a handled request id is remembered.
const REQUEST_MEMORY: SignedDuration = SignedDuration::from_hours(7 * 24);

#[derive(Clone, Debug, PartialEq)]
pub enum Schedule {
    Every(SignedDuration),
    At { times: Vec<Time>, zone: TimeZone },
}

/// `90m`, `6h`, `2d`.
fn interval(text: &str) -> Option<SignedDuration> {
    let (n, unit) = text.split_at_checked(text.len().checked_sub(1)?)?;
    if n.is_empty() || !n.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let n: i64 = n.parse().ok()?;
    match unit {
        "m" => n.checked_mul(60),
        "h" => n.checked_mul(3600),
        "d" => n.checked_mul(86_400),
        _ => None,
    }
    .map(SignedDuration::from_secs)
}

/// `HH:MM`, 24 hours.
fn clock(text: &str) -> Option<Time> {
    let (h, m) = text.split_once(':')?;
    if h.len() != 2 || m.len() != 2 || !h.bytes().chain(m.bytes()).all(|b| b.is_ascii_digit()) {
        return None;
    }
    Time::new(h.parse().ok()?, m.parse().ok()?, 0, 0).ok()
}

impl Schedule {
    /// `null`, `{"every": "6h"}` or `{"at": ["06:00"], "timeZone": "America/Santiago"}`.
    pub fn parse(raw: &Value) -> Result<Option<Schedule>, String> {
        let object = match raw {
            Value::Null => return Ok(None),
            Value::Object(o) => o,
            _ => return Err("no es un objeto".into()),
        };
        if let Some(k) = object.keys().find(|k| !["every", "at", "timeZone"].contains(&k.as_str())) {
            return Err(format!("tiene el campo desconocido {k}"));
        }
        match (object.get("every"), object.get("at")) {
            (Some(every), None) if !object.contains_key("timeZone") => {
                let d = every.as_str().and_then(interval).ok_or("every es un intervalo como 30m, 6h o 2d")?;
                if d < MIN_EVERY || d > MAX_EVERY {
                    return Err("every va de 5 minutos a 30 días".into());
                }
                Ok(Some(Schedule::Every(d)))
            }
            (None, Some(at)) => {
                let list = at.as_array().filter(|l| (1..=MAX_TIMES).contains(&l.len())).ok_or("at es una lista de 1 a 24 horas HH:MM")?;
                let mut times = list.iter().map(|t| t.as_str().and_then(clock)).collect::<Option<Vec<Time>>>().ok_or("at tiene una hora que no es HH:MM")?;
                times.sort();
                times.dedup();
                let name = object.get("timeZone").and_then(Value::as_str).ok_or("at necesita timeZone")?;
                let zone = TimeZone::get(name).map_err(|_| "timeZone no es una zona horaria IANA".to_string())?;
                Ok(Some(Schedule::At { times, zone }))
            }
            _ => Err("lleva every, o at con timeZone".into()),
        }
    }

    /// The instants of `times` on `date` in `zone`. A time a DST change skips moves forward by the
    /// gap; a time it repeats takes its first occurrence.
    fn day<'a>(times: &'a [Time], zone: &'a TimeZone, date: Date) -> impl Iterator<Item = Timestamp> + 'a {
        let zone = zone.clone();
        times.iter().filter_map(move |t| date.to_datetime(*t).to_zoned_datetime(zone.clone()).ok().map(|z| z.timestamp()))
    }

    fn days(zone: &TimeZone, now: Timestamp, back: i32, ahead: i32) -> Vec<Date> {
        let today = now.to_zoned_datetime(zone.clone()).date();
        let mut days = vec![today];
        let (mut before, mut after) = (today, today);
        for _ in 0..back {
            before = before.yesterday().unwrap_or(before);
            days.insert(0, before);
        }
        for _ in 0..ahead {
            after = after.tomorrow().unwrap_or(after);
            days.push(after);
        }
        days
    }

    fn latest_slot(times: &[Time], zone: &TimeZone, now: Timestamp) -> Option<Timestamp> {
        Self::days(zone, now, 2, 0).into_iter().flat_map(|d| Self::day(times, zone, d).collect::<Vec<_>>()).filter(|t| *t <= now).max()
    }

    fn next_slot(times: &[Time], zone: &TimeZone, now: Timestamp) -> Option<Timestamp> {
        Self::days(zone, now, 0, 2).into_iter().flat_map(|d| Self::day(times, zone, d).collect::<Vec<_>>()).filter(|t| *t > now).min()
    }

    /// The slot a recipe is due for at `now`, or `None`. A recipe with `at` and no slot yet waits
    /// for its next time; after downtime the latest missed slot runs once.
    pub fn due(&self, last: &Last, now: Timestamp) -> Option<Timestamp> {
        match self {
            Schedule::Every(every) => match last.start {
                None => Some(now),
                Some(start) => start.checked_add(*every).ok().filter(|at| *at <= now),
            },
            Schedule::At { times, zone } => {
                let latest = Self::latest_slot(times, zone, now)?;
                last.slot.filter(|s| latest > *s).map(|_| latest)
            }
        }
    }

    /// When the recipe is next due, for a recipe that is not due at `now`.
    pub fn next(&self, last: &Last, now: Timestamp) -> Option<Timestamp> {
        match self {
            Schedule::Every(every) => last.start.and_then(|s| s.checked_add(*every).ok()),
            Schedule::At { times, zone } => Self::next_slot(times, zone, now),
        }
    }
}

/// The last slot and the last start of one recipe.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Last {
    pub slot: Option<Timestamp>,
    pub start: Option<Timestamp>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecipeState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_slot: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_start: Option<String>,
    /// `ok`, or the error code of the last run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_result: Option<String>,
}

/// `agenda.json`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Agenda {
    pub format: u32,
    #[serde(default)]
    pub recipes: BTreeMap<String, RecipeState>,
    /// Handled run requests: id to the time the run started.
    #[serde(default)]
    pub requests: BTreeMap<String, String>,
}

impl Default for Agenda {
    fn default() -> Self {
        Agenda { format: 1, recipes: BTreeMap::new(), requests: BTreeMap::new() }
    }
}

pub fn agenda_path(data: &Path) -> PathBuf {
    crate::identity::folder(data).join("agenda.json")
}

fn instant(text: &Option<String>) -> Option<Timestamp> {
    text.as_deref().and_then(|t| t.parse().ok())
}

/// One run to start: a request, or a recipe due for `slot`.
#[derive(Clone, Debug, PartialEq)]
pub struct Pick {
    pub recipe: String,
    pub request: Option<String>,
    pub slot: Option<Timestamp>,
}

impl Agenda {
    pub fn load(path: &Path) -> Result<Agenda, String> {
        match std::fs::read_to_string(path) {
            Ok(text) => serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Agenda::default()),
            Err(e) => Err(format!("{}: {e}", path.display())),
        }
    }

    pub fn save(&self, path: &Path) -> Result<(), String> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        }
        let tmp = path.with_extension(format!("json.tmp-{}", std::process::id()));
        std::fs::write(&tmp, serde_json::to_string_pretty(self).map_err(|e| e.to_string())?).map_err(|e| format!("{}: {e}", tmp.display()))?;
        std::fs::rename(&tmp, path).map_err(|e| format!("{}: {e}", path.display()))
    }

    pub fn last(&self, recipe: &str) -> Last {
        self.recipes.get(recipe).map(|r| Last { slot: instant(&r.last_slot), start: instant(&r.last_start) }).unwrap_or_default()
    }

    /// Gives each `at` recipe without a slot the slot `now`, so it waits for its next time.
    /// True when anything changed.
    pub fn start_schedules(&mut self, plan: &Plan, now: Timestamp) -> bool {
        let mut changed = false;
        for e in &plan.recipes {
            if matches!(e.schedule, Some(Schedule::At { .. })) {
                let r = self.recipes.entry(e.recipe.clone()).or_default();
                if r.last_slot.is_none() {
                    r.last_slot = Some(now.to_string());
                    changed = true;
                }
            }
        }
        changed
    }

    /// Records the start of a run.
    pub fn started(&mut self, pick: &Pick, now: Timestamp) {
        let r = self.recipes.entry(pick.recipe.clone()).or_default();
        r.last_start = Some(now.to_string());
        match &pick.request {
            Some(id) => {
                self.requests.insert(id.clone(), now.to_string());
            }
            None => r.last_slot = pick.slot.map(|s| s.to_string()).or(r.last_slot.take()),
        }
    }

    /// Forgets request ids handled more than 7 days before `now` that `plan` no longer has.
    pub fn prune(&mut self, plan: &Plan, now: Timestamp) {
        self.requests.retain(|id, at| plan.requests.iter().any(|r| &r.id == id) || at.parse::<Timestamp>().is_ok_and(|t| now.duration_since(t) < REQUEST_MEMORY));
    }

    /// The runs to start at `now`: requests first, oldest first, then recipes due, the most
    /// overdue first. A recipe that runs, or that another pick takes, waits. At most `free`.
    pub fn pick(&self, plan: &Plan, running: &HashSet<String>, free: usize, now: Timestamp) -> Vec<Pick> {
        let mut busy: HashSet<String> = running.clone();
        let mut picks = Vec::new();
        let mut requests: Vec<_> = plan.requests.iter().filter(|r| !self.requests.contains_key(&r.id)).collect();
        requests.sort_by(|a, b| (a.at.parse::<Timestamp>().ok(), &a.id).cmp(&(b.at.parse::<Timestamp>().ok(), &b.id)));
        for r in requests {
            if picks.len() < free && busy.insert(r.recipe.clone()) {
                picks.push(Pick { recipe: r.recipe.clone(), request: Some(r.id.clone()), slot: None });
            }
        }
        let mut due: Vec<(Timestamp, &str)> = plan.recipes.iter().filter_map(|e| Some((e.schedule.as_ref()?.due(&self.last(&e.recipe), now)?, e.recipe.as_str()))).collect();
        due.sort();
        for (slot, recipe) in due {
            if picks.len() < free && busy.insert(recipe.to_string()) {
                picks.push(Pick { recipe: recipe.into(), request: None, slot: Some(slot) });
            }
        }
        picks
    }

    /// The earliest time after `now` a recipe that does not run becomes due.
    pub fn next(&self, plan: &Plan, running: &HashSet<String>, now: Timestamp) -> Option<Timestamp> {
        plan.recipes.iter().filter(|e| !running.contains(&e.recipe)).filter_map(|e| e.schedule.as_ref()?.next(&self.last(&e.recipe), now)).filter(|t| *t > now).min()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plan::Plan;
    use serde_json::json;

    fn t(s: &str) -> Timestamp {
        s.parse().unwrap()
    }

    fn at(times: &[&str], zone: &str) -> Schedule {
        Schedule::parse(&json!({ "at": times, "timeZone": zone })).unwrap().unwrap()
    }

    #[test]
    fn schedules_parse_and_refuse_what_the_contract_does_not_allow() {
        assert_eq!(Schedule::parse(&json!({ "every": "6h" })).unwrap(), Some(Schedule::Every(SignedDuration::from_hours(6))));
        assert_eq!(Schedule::parse(&json!({ "every": "5m" })).unwrap(), Some(Schedule::Every(MIN_EVERY)));
        assert_eq!(Schedule::parse(&json!({ "every": "30d" })).unwrap(), Some(Schedule::Every(MAX_EVERY)));
        assert_eq!(Schedule::parse(&Value::Null).unwrap(), None);
        for bad in [json!({ "every": "4m" }), json!({ "every": "31d" }), json!({ "every": "6" }), json!({ "every": "h" }), json!({ "every": "-5m" }), json!({ "every": "1.5h" }), json!({ "every": 60 }), json!({ "every": "é" }), json!({ "every": "5é" })] {
            assert!(Schedule::parse(&bad).is_err(), "{bad}");
        }
        assert!(Schedule::parse(&json!({ "at": ["18:00", "06:00", "06:00"], "timeZone": "America/Santiago" })).is_ok());
        for bad in [
            json!({ "at": [], "timeZone": "America/Santiago" }),
            json!({ "at": ["6:00"], "timeZone": "America/Santiago" }),
            json!({ "at": ["24:00"], "timeZone": "America/Santiago" }),
            json!({ "at": ["06:00"] }),
            json!({ "at": ["06:00"], "timeZone": "Marte/Olympus" }),
            json!({ "at": (0..25).map(|h| format!("{:02}:00", h % 24)).collect::<Vec<_>>(), "timeZone": "UTC" }),
            json!({ "every": "6h", "at": ["06:00"], "timeZone": "UTC" }),
            json!({ "every": "6h", "timeZone": "UTC" }),
            json!({ "cada": "6h" }),
            json!("6h"),
        ] {
            assert!(Schedule::parse(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn every_counts_from_the_last_start_and_a_recipe_that_never_ran_is_due() {
        let s = Schedule::Every(SignedDuration::from_hours(6));
        let now = t("2026-12-24T12:00:00Z");
        assert_eq!(s.due(&Last::default(), now), Some(now));
        let ran = Last { start: Some(t("2026-12-24T08:00:00Z")), slot: None };
        assert_eq!(s.due(&ran, now), None);
        assert_eq!(s.next(&ran, now), Some(t("2026-12-24T14:00:00Z")));
        assert_eq!(s.due(&ran, t("2026-12-24T14:00:00Z")), Some(t("2026-12-24T14:00:00Z")));
        assert_eq!(s.due(&ran, t("2026-12-27T00:00:00Z")), Some(t("2026-12-24T14:00:00Z")), "after downtime it is due once");
    }

    #[test]
    fn at_follows_local_time_across_dst_changes() {
        let madrid = at(&["02:30", "12:00"], "Europe/Madrid");
        let Schedule::At { times, zone } = &madrid else { unreachable!() };
        let slots = |date: &str| Schedule::day(times, zone, date.parse().unwrap()).collect::<Vec<_>>();
        assert_eq!(slots("2026-03-28"), [t("2026-03-28T01:30:00Z"), t("2026-03-28T11:00:00Z")]);
        assert_eq!(slots("2026-03-29"), [t("2026-03-29T01:30:00Z"), t("2026-03-29T10:00:00Z")], "02:30 does not exist that day: it runs at 03:30 CEST");
        assert_eq!(slots("2026-03-30"), [t("2026-03-30T00:30:00Z"), t("2026-03-30T10:00:00Z")]);
        assert_eq!(slots("2026-10-25"), [t("2026-10-25T00:30:00Z"), t("2026-10-25T11:00:00Z")], "02:30 happens twice that day: the first one");

        let santiago = at(&["06:00"], "America/Santiago");
        let Schedule::At { times, zone } = &santiago else { unreachable!() };
        let six = |date: &str| Schedule::day(times, zone, date.parse().unwrap()).next().unwrap();
        assert_eq!(six("2026-04-04"), t("2026-04-04T09:00:00Z"));
        assert_eq!(six("2026-04-05"), t("2026-04-05T10:00:00Z"));
        assert_eq!(six("2026-09-06"), t("2026-09-06T09:00:00Z"));
    }

    #[test]
    fn at_waits_for_its_next_time_and_runs_a_missed_slot_once() {
        let s = at(&["06:00", "18:00"], "America/Santiago");
        let now = t("2026-12-24T15:00:00Z");
        assert_eq!(s.due(&Last::default(), now), None, "without a slot it waits");
        let waiting = Last { slot: Some(now), start: None };
        assert_eq!(s.due(&waiting, now), None);
        assert_eq!(s.next(&waiting, now), Some(t("2026-12-24T21:00:00Z")));
        assert_eq!(s.due(&waiting, t("2026-12-24T21:00:00Z")), Some(t("2026-12-24T21:00:00Z")));
        let down = t("2026-12-27T13:00:00Z");
        assert_eq!(s.due(&waiting, down), Some(t("2026-12-27T09:00:00Z")), "four slots missed, the latest runs");
        let ran = Last { slot: Some(t("2026-12-27T09:00:00Z")), start: Some(down) };
        assert_eq!(s.due(&ran, down), None);
        assert_eq!(s.next(&ran, down), Some(t("2026-12-27T21:00:00Z")));
    }

    fn plan(value: serde_json::Value) -> Plan {
        Plan::parse(&serde_json::to_vec(&value).unwrap()).unwrap()
    }

    #[test]
    fn requests_run_once_also_after_a_restart_and_runs_never_overlap() {
        let dir = tempfile::tempdir().unwrap();
        let path = agenda_path(dir.path());
        let p = plan(json!({
            "format": 1, "number": 4,
            "recipes": [
                { "recipe": "ventas", "schedule": { "every": "1h" } },
                { "recipe": "cobros", "schedule": { "at": ["06:00"], "timeZone": "UTC" } },
                { "recipe": "stock", "schedule": null }
            ],
            "requests": [
                { "id": "r-2", "recipe": "stock", "at": "2026-12-24T11:59:00Z" },
                { "id": "r-1", "recipe": "stock", "at": "2026-12-24T11:58:00Z" },
                { "id": "r-3", "recipe": "ventas", "at": "2026-12-24T11:59:30Z" }
            ],
            "limits": { "concurrentRuns": 2 }
        }));
        let now = t("2026-12-24T12:00:00Z");
        let mut agenda = Agenda::load(&path).unwrap();
        assert!(agenda.start_schedules(&p, now));
        assert!(!agenda.start_schedules(&p, now));
        let first = agenda.pick(&p, &HashSet::new(), 4, now);
        assert_eq!(
            first,
            [
                Pick { recipe: "stock".into(), request: Some("r-1".into()), slot: None },
                Pick { recipe: "ventas".into(), request: Some("r-3".into()), slot: None },
            ],
            "r-2 waits for r-1, and ventas, due too, runs once for its request"
        );
        for pick in &first {
            agenda.started(pick, now);
        }
        agenda.save(&path).unwrap();

        let mut restarted = Agenda::load(&path).unwrap();
        assert_eq!(restarted, agenda);
        let running: HashSet<String> = ["stock".to_string()].into();
        assert_eq!(restarted.pick(&p, &running, 4, now), [], "stock runs; ventas started a minute ago");
        let later = t("2026-12-24T12:05:00Z");
        assert_eq!(restarted.pick(&p, &HashSet::new(), 4, later), [Pick { recipe: "stock".into(), request: Some("r-2".into()), slot: None }]);
        restarted.started(&Pick { recipe: "stock".into(), request: Some("r-2".into()), slot: None }, later);
        assert_eq!(restarted.pick(&p, &HashSet::new(), 4, later), []);
        assert_eq!(restarted.next(&p, &HashSet::new(), later), Some(t("2026-12-24T13:00:00Z")));
        let six = t("2026-12-25T06:00:00Z");
        assert_eq!(
            restarted.pick(&p, &HashSet::new(), 1, six),
            [Pick { recipe: "ventas".into(), request: None, slot: Some(t("2026-12-24T13:00:00Z")) }],
            "the most overdue first, within the limit"
        );
        let week = t("2027-01-02T00:00:00Z");
        restarted.prune(&p, week);
        assert_eq!(restarted.requests.len(), 3, "a request still in the plan keeps its mark");
        assert!(restarted.pick(&p, &HashSet::new(), 4, week).iter().all(|p| p.request.is_none()));
        restarted.prune(&Plan::default(), week);
        assert!(restarted.requests.is_empty());
    }
}

//! When scheduled work runs next: the cookie robot's tasks and the recipe
//! tasks share this. Times are the computer's local time.

use chrono::{DateTime, Datelike, Local, NaiveTime, TimeZone, Timelike, Utc};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Schedule {
  /// "manual"; "interval" (every `every_minutes`); "daily" (at `at`, on
  /// `days`); "once" (at `once_at`); "cron" (`cron`, five fields); "startup"
  /// (each time the app starts).
  pub kind: String,
  pub every_minutes: u32,
  /// "HH:MM", local time.
  pub at: String,
  /// 0 = Sunday … 6 = Saturday; empty: every day.
  pub days: Vec<u8>,
  pub once_at: Option<DateTime<Utc>>,
  pub cron: String,
}

impl Default for Schedule {
  fn default() -> Self {
    Self { kind: "manual".into(), every_minutes: 240, at: "09:00".into(), days: vec![], once_at: None, cron: String::new() }
  }
}

impl Schedule {
  pub fn clean(&mut self, kinds: &[&str]) {
    self.every_minutes = self.every_minutes.clamp(5, 7 * 24 * 60);
    self.days.retain(|d| *d < 7);
    self.days.sort();
    self.days.dedup();
    self.cron = self.cron.split_whitespace().collect::<Vec<_>>().join(" ");
    if !kinds.contains(&self.kind.as_str()) {
      self.kind = "manual".into();
    }
  }
}

/// When work on this schedule runs next after `from`, or None when only by
/// hand (or a "once" time that has passed, or a cron that never fires).
pub fn next_run(s: &Schedule, from: DateTime<Utc>) -> Option<DateTime<Utc>> {
  match s.kind.as_str() {
    "interval" => Some(from + chrono::Duration::minutes(i64::from(s.every_minutes.clamp(5, 7 * 24 * 60)))),
    "daily" => {
      let at = NaiveTime::parse_from_str(&s.at, "%H:%M").unwrap_or(NaiveTime::from_hms_opt(9, 0, 0)?);
      let local = from.with_timezone(&Local);
      for d in 0..=8 {
        let day = local.date_naive() + chrono::Duration::days(d);
        if !s.days.is_empty() && !s.days.contains(&(day.weekday().num_days_from_sunday() as u8)) {
          continue;
        }
        // A time skipped by a clock change: the next day that has it.
        let Some(t) = Local.from_local_datetime(&day.and_time(at)).earliest() else { continue };
        let t = t.with_timezone(&Utc);
        if t > from {
          return Some(t);
        }
      }
      None
    }
    "once" => s.once_at.filter(|t| *t > from),
    "cron" => Cron::parse(&s.cron).ok()?.next_after(from),
    _ => None,
  }
}

/* ------------------------------------------------------------ cron */

/// A five-field cron line: minute, hour, day of month, month, day of week.
/// Each field takes `*`, numbers, `a-b` ranges, `/n` steps and lists, and
/// month and day names (JAN, MON). As in the classic cron, when both day
/// fields are restricted a day matching either one runs.
#[derive(Debug, Clone, PartialEq)]
pub struct Cron {
  minutes: Vec<bool>,
  hours: Vec<bool>,
  dom: Vec<bool>,
  months: Vec<bool>,
  dow: Vec<bool>,
  dom_any: bool,
  dow_any: bool,
}

const MONTHS: [&str; 12] = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const DAYS: [&str; 7] = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

fn field(text: &str, min: u32, max: u32, names: &[&str], what: &str) -> Result<Vec<bool>, String> {
  let mut set = vec![false; (max + 1) as usize];
  let value = |s: &str| -> Result<u32, String> {
    let up = s.to_ascii_uppercase();
    if let Some(i) = names.iter().position(|n| *n == up) {
      return Ok(i as u32 + min);
    }
    s.parse::<u32>().map_err(|_| format!("\"{s}\" is not a valid {what}"))
  };
  for part in text.split(',') {
    let (range, step) = match part.split_once('/') {
      Some((r, s)) => (r, s.parse::<u32>().map_err(|_| format!("\"{s}\" is not a valid step"))?),
      None => (part, 1),
    };
    if step == 0 {
      return Err("a step of 0 never runs".into());
    }
    let (lo, hi) = if range == "*" {
      (min, max)
    } else if let Some((a, b)) = range.split_once('-') {
      (value(a)?, value(b)?)
    } else {
      let v = value(range)?;
      (v, if part.contains('/') { max } else { v })
    };
    // Sunday may be written 7.
    let (lo, hi) = if what == "weekday" { (lo.min(7), hi.min(7)) } else { (lo, hi) };
    let top = if what == "weekday" { 7 } else { max };
    if lo < min || hi > top || lo > hi {
      return Err(format!("{what} {range} is out of range {min}-{max}"));
    }
    let mut v = lo;
    while v <= hi {
      set[(if what == "weekday" && v == 7 { 0 } else { v }) as usize] = true;
      v += step;
    }
  }
  Ok(set)
}

impl Cron {
  pub fn parse(line: &str) -> Result<Cron, String> {
    let line = line.trim();
    let f: Vec<&str> = match line {
      "@hourly" => vec!["0", "*", "*", "*", "*"],
      "@daily" | "@midnight" => vec!["0", "0", "*", "*", "*"],
      "@weekly" => vec!["0", "0", "*", "*", "0"],
      "@monthly" => vec!["0", "0", "1", "*", "*"],
      _ => line.split_whitespace().collect(),
    };
    if f.len() != 5 {
      return Err("a cron line has five fields: minute hour day month weekday".into());
    }
    Ok(Cron {
      minutes: field(f[0], 0, 59, &[], "minute")?,
      hours: field(f[1], 0, 23, &[], "hour")?,
      dom: field(f[2], 1, 31, &[], "day")?,
      months: field(f[3], 1, 12, &MONTHS, "month")?,
      dow: field(f[4], 0, 6, &DAYS, "weekday")?,
      dom_any: f[2] == "*",
      dow_any: f[4] == "*",
    })
  }

  fn day_matches(&self, d: chrono::NaiveDate) -> bool {
    if !self.months[d.month() as usize] {
      return false;
    }
    let dom = self.dom[d.day() as usize];
    let dow = self.dow[d.weekday().num_days_from_sunday() as usize];
    match (self.dom_any, self.dow_any) {
      (true, true) => true,
      (true, false) => dow,
      (false, true) => dom,
      (false, false) => dom || dow,
    }
  }

  /// The first minute after `from` the line runs, within five years.
  pub fn next_after(&self, from: DateTime<Utc>) -> Option<DateTime<Utc>> {
    let local = from.with_timezone(&Local);
    let today = local.date_naive();
    for d in 0..(5 * 366) {
      let day = today + chrono::Duration::days(d);
      if !self.day_matches(day) {
        continue;
      }
      for h in 0..24u32 {
        if !self.hours[h as usize] || (d == 0 && h < local.hour()) {
          continue;
        }
        for m in 0..60u32 {
          if !self.minutes[m as usize] {
            continue;
          }
          let Some(naive) = day.and_hms_opt(h, m, 0) else { continue };
          // A minute skipped by a clock change does not run that day.
          let Some(t) = Local.from_local_datetime(&naive).earliest() else { continue };
          let t = t.with_timezone(&Utc);
          if t > from {
            return Some(t);
          }
        }
      }
    }
    None
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  fn at(s: &str) -> DateTime<Utc> {
    Local.from_local_datetime(&chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M").unwrap()).earliest().unwrap().with_timezone(&Utc)
  }

  #[test]
  fn schedules() {
    let manual = Schedule::default();
    assert_eq!(next_run(&manual, Utc::now()), None);
    let every = Schedule { kind: "interval".into(), every_minutes: 90, ..Default::default() };
    assert_eq!(next_run(&every, at("2026-12-18 10:00")), Some(at("2026-12-18 11:30")));
    let daily = Schedule { kind: "daily".into(), at: "09:30".into(), ..Default::default() };
    assert_eq!(next_run(&daily, at("2026-12-18 08:00")), Some(at("2026-12-18 09:30")));
    assert_eq!(next_run(&daily, at("2026-12-18 09:30")), Some(at("2026-12-19 09:30")));
    // 2026-12-18 is a Friday; Monday and Wednesday only.
    let weekdays = Schedule { kind: "daily".into(), at: "07:00".into(), days: vec![1, 3], ..Default::default() };
    assert_eq!(next_run(&weekdays, at("2026-12-18 08:00")), Some(at("2026-12-21 07:00")));
    let once = Schedule { kind: "once".into(), once_at: Some(at("2026-12-20 10:00")), ..Default::default() };
    assert_eq!(next_run(&once, at("2026-12-18 08:00")), Some(at("2026-12-20 10:00")));
    assert_eq!(next_run(&once, at("2026-12-20 10:00")), None);
    let startup = Schedule { kind: "startup".into(), ..Default::default() };
    assert_eq!(next_run(&startup, at("2026-12-18 08:00")), None);
  }

  #[test]
  fn cron_lines() {
    let c = |l: &str, from: &str| Cron::parse(l).unwrap().next_after(at(from));
    assert_eq!(c("*/15 * * * *", "2026-12-18 10:07"), Some(at("2026-12-18 10:15")));
    assert_eq!(c("0 9 * * MON-FRI", "2026-12-18 09:00"), Some(at("2026-12-21 09:00")));
    assert_eq!(c("30 8,20 * * *", "2026-12-18 08:30"), Some(at("2026-12-18 20:30")));
    assert_eq!(c("0 0 1 JAN *", "2026-12-18 08:00"), Some(at("2027-01-01 00:00")));
    assert_eq!(c("@daily", "2026-12-18 08:00"), Some(at("2026-12-19 00:00")));
    // Sunday as 7; both day fields: either one.
    assert_eq!(c("0 12 * * 7", "2026-12-18 08:00"), Some(at("2026-12-20 12:00")));
    assert_eq!(c("0 12 25 * 1", "2026-12-18 08:00"), Some(at("2026-12-21 12:00")));
    assert_eq!(c("0 0 29 2 *", "2026-12-18 08:00"), Some(at("2028-02-29 00:00")));
    assert!(Cron::parse("* * *").is_err());
    assert!(Cron::parse("61 * * * *").is_err());
    assert!(Cron::parse("*/0 * * * *").is_err());
    assert!(Cron::parse("0 9 * * XYZ").is_err());
  }
}

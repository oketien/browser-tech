//! What profiles are sorted by: groups (with their shared bookmarks),
//! statuses, tags and templates. One file, library.json, next to settings.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use super::model::{sanitize, ProfileSettings};

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Bookmark {
  pub id: String,
  pub title: String,
  pub url: String,
  /// Folder path inside the group's bookmark folder ("" for its top).
  pub folder: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Group {
  pub id: String,
  pub name: String,
  pub color: String,
  pub order: f64,
  pub bookmarks: Vec<Bookmark>,
  /// Extension library ids every profile of the group loads.
  pub extensions: Vec<String>,
  /// Its profiles may open without a proxy or VPN while the launch guard
  /// (Settings, `requireProxy`) is on: a group of profiles meant to run direct.
  pub allow_direct: bool,
  pub created_at: DateTime<Utc>,
  /// A team's folder (J2); none: this account's own group.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub team: Option<String>,
}

impl Default for Group {
  fn default() -> Self {
    Self { id: String::new(), name: String::new(), color: "#6d5efc".into(), order: 0.0, bookmarks: Vec::new(), extensions: Vec::new(), allow_direct: false, created_at: Utc::now(), team: None }
  }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Status {
  pub id: String,
  pub name: String,
  pub color: String,
  pub order: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Tag {
  pub name: String,
  pub color: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Template {
  pub id: String,
  pub name: String,
  pub settings: ProfileSettings,
  /// Create this many at once by default.
  pub count: u32,
  pub name_pattern: String,
  pub created_at: DateTime<Utc>,
  pub updated_at: DateTime<Utc>,
}

impl Default for Template {
  fn default() -> Self {
    let now = Utc::now();
    Self { id: String::new(), name: String::new(), settings: ProfileSettings::default(), count: 1, name_pattern: String::new(), created_at: now, updated_at: now }
  }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Library {
  pub groups: Vec<Group>,
  pub statuses: Vec<Status>,
  pub tags: Vec<Tag>,
  pub templates: Vec<Template>,
  /// The starter statuses were added once; deleting them is final.
  pub seeded: bool,
}

pub const PALETTE: &[&str] = &["#6d5efc", "#0ea5e9", "#10b981", "#f59e0b", "#ef4444", "#ec4899", "#8b5cf6", "#64748b"];

pub fn is_color(s: &str) -> bool {
  s.len() == 7 && s.starts_with('#') && s[1..].chars().all(|c| c.is_ascii_hexdigit())
}

fn clip(s: &str, max: usize) -> String {
  s.trim().chars().take(max).collect()
}

impl Library {
  /// The starter statuses, named in `lang` (the app's language at first start).
  pub fn seed(&mut self, lang: &str) {
    if self.seeded {
      return;
    }
    self.seeded = true;
    let names: [(&str, &str); 4] = [("new", "#64748b"), ("active", "#10b981"), ("warming", "#f59e0b"), ("banned", "#ef4444")];
    for (i, (id, color)) in names.into_iter().enumerate() {
      if !self.statuses.iter().any(|s| s.id == id) {
        let name = crate::i18n::text_in(lang, &format!("status.{id}"));
        self.statuses.push(Status { id: id.into(), name: name.into(), color: color.into(), order: i as f64 });
      }
    }
  }

  /// Make whatever was loaded valid: names, colors, unique ids, order.
  pub fn sanitize(&mut self) {
    let mut seen = std::collections::HashSet::new();
    self.groups.retain(|g| !g.id.is_empty() && seen.insert(g.id.clone()));
    for g in &mut self.groups {
      g.name = clip(&g.name, 100);
      if g.name.is_empty() {
        g.name = "Group".into();
      }
      if !is_color(&g.color) {
        g.color = PALETTE[0].into();
      }
      g.bookmarks.retain(|b| !b.url.trim().is_empty());
      for b in &mut g.bookmarks {
        b.title = clip(&b.title, 300);
        b.url = clip(&b.url, 4096);
        b.folder = clip(&b.folder, 300);
      }
    }
    self.groups.sort_by(|a, b| a.order.total_cmp(&b.order));
    let mut seen = std::collections::HashSet::new();
    self.statuses.retain(|s| !s.id.is_empty() && seen.insert(s.id.clone()));
    for s in &mut self.statuses {
      s.name = clip(&s.name, 60);
      if !is_color(&s.color) {
        s.color = PALETTE[7].into();
      }
    }
    self.statuses.sort_by(|a, b| a.order.total_cmp(&b.order));
    let mut seen = std::collections::HashSet::new();
    self.tags.retain(|t| !t.name.trim().is_empty() && seen.insert(t.name.trim().to_lowercase()));
    for t in &mut self.tags {
      t.name = clip(&t.name, 50);
      if !is_color(&t.color) {
        t.color = PALETTE[7].into();
      }
    }
    let mut seen = std::collections::HashSet::new();
    self.templates.retain(|t| !t.id.is_empty() && seen.insert(t.id.clone()));
    for t in &mut self.templates {
      t.name = clip(&t.name, 100);
      t.count = t.count.clamp(1, 500);
      t.name_pattern = clip(&t.name_pattern, 200);
      sanitize(&mut t.settings);
    }
  }

  pub fn has_group(&self, id: &str) -> bool {
    self.groups.iter().any(|g| g.id == id)
  }

  pub fn has_status(&self, id: &str) -> bool {
    self.statuses.iter().any(|s| s.id == id)
  }

  /// Register tags that profiles use but the library does not list yet.
  pub fn learn_tags<'a>(&mut self, tags: impl IntoIterator<Item = &'a String>) -> bool {
    let mut changed = false;
    for t in tags {
      if !self.tags.iter().any(|x| x.name.eq_ignore_ascii_case(t)) {
        let color = PALETTE[self.tags.len() % PALETTE.len()];
        self.tags.push(Tag { name: t.clone(), color: color.into() });
        changed = true;
      }
    }
    changed
  }

  pub fn next_order(&self) -> f64 {
    self.groups.iter().map(|g| g.order).fold(-1.0, f64::max) + 1.0
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn seed_once_and_sanitize() {
    let mut lib = Library::default();
    lib.seed("vi");
    assert_eq!(lib.statuses.len(), 4);
    assert_eq!(lib.statuses[3].name, "Bị khóa");
    lib.statuses.clear();
    lib.seed("vi");
    assert!(lib.statuses.is_empty(), "deleted starters stay deleted");
    let mut de = Library::default();
    de.seed("de");
    assert_eq!(de.statuses.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), ["Neu", "Aktiv", "Aufwärmen", "Gesperrt"]);

    lib.groups = vec![
      Group { id: "a".into(), name: " ".into(), color: "red".into(), order: 2.0, ..Default::default() },
      Group { id: "a".into(), name: "dup".into(), ..Default::default() },
      Group { id: "b".into(), name: "B".into(), order: 1.0, ..Default::default() },
    ];
    lib.tags = vec![Tag { name: "x".into(), color: "".into() }, Tag { name: "X".into(), color: "#000000".into() }];
    lib.sanitize();
    assert_eq!(lib.groups.iter().map(|g| g.id.as_str()).collect::<Vec<_>>(), ["b", "a"]);
    assert_eq!(lib.groups[1].name, "Group");
    assert!(is_color(&lib.groups[1].color));
    assert_eq!(lib.tags.len(), 1);
    assert!(lib.learn_tags(&["y".to_string()]));
    assert!(!lib.learn_tags(&["Y".to_string()]));
  }
}

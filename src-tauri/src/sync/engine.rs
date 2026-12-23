//! One sync pass: take what changed on the server, merge it in, send what
//! changed here; and the parts around opening and closing a profile.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use anyhow::{anyhow, Result};
use chrono::{DateTime, Utc};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde_json::{json, Value};

use serde::Serialize;

use super::account::Account;
use super::api::{Api, ApiError};
use super::crypto::{self, Key, SpaceKey};
use super::files::{self, Manifest};
use super::local::{self, Item, KINDS, TEAM_KINDS};
use super::merge;
use super::state::{self, Conflict, Rec, SpaceState};
use super::{config, Config};
use crate::profiles::{self, coded};

/// A team this account is in, as the server says (J2).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamInfo {
  pub id: String,
  pub name: String,
  pub role: String,
  /// Folders a member or viewer is limited to; empty: all.
  pub folders: Vec<String>,
  pub owner_id: String,
  pub key_version: i64,
  /// This device could not open the team's key (it arrives with a sync).
  pub no_key: bool,
}

impl TeamInfo {
  pub fn manages(&self) -> bool {
    matches!(self.role.as_str(), "owner" | "admin")
  }
  /// May this account put things into `folder` ("" for none)?
  pub fn can_file(&self, folder: &str) -> bool {
    match self.role.as_str() {
      "owner" | "admin" => true,
      "member" => self.folders.is_empty() || self.folders.iter().any(|f| f == folder),
      _ => false,
    }
  }
}

/// A space this device syncs to, with its key: the account's own, or a team.
#[derive(Clone)]
pub struct Ctx {
  pub api: Api,
  pub space: String,
  pub key: Arc<SpaceKey>,
  pub key_version: i64,
  pub team: Option<TeamInfo>,
}

impl Ctx {
  /// The team id, or none for the account's own space.
  pub fn scope(&self) -> Option<&str> {
    self.team.as_ref().map(|t| t.id.as_str())
  }
  fn kinds(&self) -> &'static [&'static str] {
    if self.team.is_some() {
      TEAM_KINDS
    } else {
      KINDS
    }
  }
}

/// Space keys this device opened: (space, key version) -> key.
type KeyCache = HashMap<(String, i64), Arc<SpaceKey>>;
static KEYS: Lazy<Mutex<KeyCache>> = Lazy::new(|| Mutex::new(HashMap::new()));
/// The same keys, raw, to seal them to a new team member.
static RAW: Lazy<Mutex<HashMap<(String, i64), Key>>> = Lazy::new(|| Mutex::new(HashMap::new()));

pub fn forget_keys() {
  KEYS.lock().clear();
  RAW.lock().clear();
}

/// Every key version of a space this device has, raw (to seal to others).
pub fn raw_keys(space: &str) -> Vec<(i64, Key)> {
  let mut v: Vec<(i64, Key)> = RAW.lock().iter().filter(|((s, _), _)| s == space).map(|((_, v), k)| (*v, k.clone())).collect();
  v.sort_by_key(|(v, _)| *v);
  v
}

/// The account's spaces: its own first, then its teams. Teams whose key this
/// device cannot open yet are left out (and marked in the team list).
pub async fn spaces(a: &Account) -> Result<Vec<Ctx>> {
  let api = a.api();
  let res = api.get("/spaces").await.map_err(super::api_error)?;
  let mut out = Vec::new();
  let mut teams = Vec::new();
  for s in res["spaces"].as_array().into_iter().flatten() {
    let id = s["id"].as_str().unwrap_or("").to_string();
    let version = s["keyVersion"].as_i64().unwrap_or(1);
    let personal = s["kind"] == json!("personal");
    let key = space_key(a, &id, &s["keys"], version);
    let team = (!personal).then(|| TeamInfo {
      id: id.clone(),
      name: s["name"].as_str().unwrap_or("").to_string(),
      role: s["role"].as_str().unwrap_or("viewer").to_string(),
      folders: s["folders"].as_array().into_iter().flatten().filter_map(|f| f.as_str().map(str::to_string)).collect(),
      owner_id: s["ownerId"].as_str().unwrap_or("").to_string(),
      key_version: version,
      no_key: key.is_err(),
    });
    if let Some(t) = &team {
      teams.push(t.clone());
    }
    match key {
      Ok(key) => {
        let ctx = Ctx { api: api.clone(), space: id, key, key_version: version, team };
        if personal {
          out.insert(0, ctx);
        } else {
          out.push(ctx);
        }
      }
      Err(e) if personal => return Err(e),
      Err(e) => tracing::warn!(team = %id, "cannot open the team's key here yet: {e:#}"),
    }
  }
  if out.first().is_none_or(|c| c.team.is_some()) {
    return Err(anyhow!("the account has no personal space"));
  }
  super::set_teams(teams);
  Ok(out)
}

/// The account's own space.
pub async fn ctx(a: &Account) -> Result<Ctx> {
  Ok(spaces(a).await?.swap_remove(0))
}

/// The space of a team (or the account's own, for none).
pub async fn ctx_for(a: &Account, team: Option<&str>) -> Result<Ctx> {
  spaces(a)
    .await?
    .into_iter()
    .find(|c| c.scope() == team)
    .ok_or_else(|| coded("team_gone", "this account is not in that team (any more)"))
}

fn space_key(a: &Account, space: &str, keys: &Value, version: i64) -> Result<Arc<SpaceKey>> {
  if let Some(k) = KEYS.lock().get(&(space.to_string(), version)) {
    return Ok(k.clone());
  }
  let me = a.keypair()?;
  let mut out = None;
  for k in keys.as_array().into_iter().flatten() {
    let v = k["version"].as_i64().unwrap_or(0);
    let Ok(raw) = crypto::unb64(k["wrapped"].as_str().unwrap_or("")).and_then(|b| crypto::open_sealed(&me, &b)) else { continue };
    let Ok(raw32) = <[u8; 32]>::try_from(raw.as_slice()) else { continue };
    let sk = Arc::new(SpaceKey::new(&raw32));
    KEYS.lock().insert((space.to_string(), v), sk.clone());
    RAW.lock().insert((space.to_string(), v), Key::new(raw32));
    if v == version {
      out = Some(sk);
    }
  }
  out.ok_or_else(|| coded("sync_no_key", "this device cannot open the space's key; sign in again"))
}

pub fn key_for(ctx: &Ctx, version: i64) -> Option<Arc<SpaceKey>> {
  if version == ctx.key_version {
    return Some(ctx.key.clone());
  }
  KEYS.lock().get(&(ctx.space.clone(), version)).cloned()
}

pub fn kind_on(cfg: &Config, kind: &str) -> bool {
  match kind {
    "settings" => cfg.settings,
    "status" | "tag" | "group" | "template" | "profile" | "preview" => cfg.profiles,
    "data" => cfg.profiles && cfg.browser_data,
    "proxy" => cfg.proxies,
    "extension" => cfg.extensions,
    "recipe" | "table" => cfg.automation,
    _ => false,
  }
}

fn skipped(ctx: &Ctx, cfg: &Config, kind: &str, id: &str) -> bool {
  skipped_in(ctx.scope(), cfg, kind, id)
}

fn skipped_in(scope: Option<&str>, cfg: &Config, kind: &str, id: &str) -> bool {
  scope.is_none() && matches!(kind, "profile" | "preview" | "data") && cfg.skip_profiles.iter().any(|s| s == id)
}

/// Is this the thing as it was last synced (nothing to send)?
fn synced(rec: &Rec, hash: &str) -> bool {
  !rec.d && rec.v > 0 && rec.h == hash
}

/// Did this device edit an object later than the other side? `mine`: when
/// the edit here was made; `theirs`: when the other edit reached the server
/// (no later than it was made). None when this device's time is not known.
fn local_is_later(mine: Option<DateTime<Utc>>, theirs: &str) -> Option<bool> {
  let theirs = DateTime::parse_from_rfc3339(theirs).ok()?.with_timezone(&Utc);
  Some(mine? > theirs)
}

/// Note when this device changed what it has not sent yet, without asking
/// the server (so offline too): `at`, the first local change since the last
/// look. What already has a time keeps it. The caller holds the pass lock.
pub fn note_edits(at: DateTime<Utc>) {
  let cfg = config();
  for space in super::space_ids() {
    let mut st = state::load(&space);
    let scope = match st.personal {
      Some(true) => None,
      Some(false) => Some(space.as_str()),
      // Not synced since an update: the server says whose space it is.
      None => continue,
    };
    let mut noted = false;
    for item in local::snapshot(&cfg, scope) {
      if !kind_on(&cfg, item.kind) || skipped_in(scope, &cfg, item.kind, &item.id) {
        continue;
      }
      let key = item.key();
      if st.edited.contains_key(&key) || synced(&st.objects.get(&key).cloned().unwrap_or_default(), &item.hash()) {
        continue;
      }
      st.edited.insert(key, at);
      noted = true;
    }
    if noted {
      if let Err(e) = state::save(&space, &st) {
        tracing::warn!("could not note the time of an edit: {e:#}");
      }
    }
  }
}

/// An object from the server, opened.
#[derive(Debug, Clone)]
pub struct Remote {
  pub kind: String,
  pub id: String,
  pub version: i64,
  /// Its place in the space's change list.
  pub seq: i64,
  pub deleted: bool,
  pub hidden: bool,
  pub body: Value,
  pub updated_at: String,
  pub by: String,
}

impl Remote {
  fn key(&self) -> String {
    local::key_of(&self.kind, &self.id)
  }
}

pub fn open_item(ctx: &Ctx, v: &Value) -> Result<Remote> {
  let kind = v["kind"].as_str().unwrap_or("").to_string();
  let id = v["id"].as_str().unwrap_or("").to_string();
  let deleted = v["deleted"].as_bool().unwrap_or(false);
  let hidden = v["hidden"].as_bool().unwrap_or(false);
  let body = if deleted || hidden {
    Value::Null
  } else {
    let kv = v["keyVersion"].as_i64().unwrap_or(1);
    let key = key_for(ctx, kv).ok_or_else(|| anyhow!("no key for version {kv}"))?;
    let sealed = crypto::unb64(v["body"].as_str().unwrap_or(""))?;
    serde_json::from_slice(&key.open_object(&ctx.space, &kind, &id, &sealed)?)?
  };
  let by = [v["updatedBy"]["name"].as_str().unwrap_or(""), v["device"].as_str().unwrap_or("")].iter().filter(|s| !s.is_empty()).cloned().collect::<Vec<_>>().join(" · ");
  Ok(Remote { kind, id, version: v["version"].as_i64().unwrap_or(0), seq: v["seq"].as_i64().unwrap_or(0), deleted, hidden, body, updated_at: v["updatedAt"].as_str().unwrap_or("").into(), by })
}

fn name_of(kind: &str, body: &Value) -> String {
  match kind {
    "profile" => body["profile"]["name"].as_str(),
    "settings" => Some(""),
    _ => body["name"].as_str(),
  }
  .unwrap_or("")
  .to_string()
}

fn has_files(kind: &str) -> bool {
  matches!(kind, "extension" | "table")
}

/// Where an object's files go and which paths it may hold.
fn files_spec(kind: &str, id: &str, body: &Value) -> Option<(std::path::PathBuf, Vec<String>)> {
  let root = crate::paths::get().root.clone();
  match kind {
    "extension" => {
      let dir = body["dir"].as_str().unwrap_or("").to_string();
      let prefix = format!("extensions/{id}/");
      (dir.starts_with(&prefix) && files::safe_rel(&dir, &["extensions"])).then_some((root, vec![dir]))
    }
    "table" => Some((root, vec![format!("tables/{id}.jsonl")])),
    _ => None,
  }
}

/* ------------------------------------------------------------ a pass */

pub struct Outcome {
  pub again: bool,
  pub pulled: usize,
  pub pushed: usize,
}

/// One sync of every space: the account's own, then each team.
pub async fn pass(a: &Account, full: bool) -> Result<Outcome> {
  let cfg = config();
  let all = spaces(a).await?;
  forget_left(&super::teams());
  let mut out = Outcome { again: false, pulled: 0, pushed: 0 };
  for ctx in &all {
    match pass_space(ctx, &all, &cfg, full).await {
      Ok(o) => {
        out.again |= o.again;
        out.pulled += o.pulled;
        out.pushed += o.pushed;
      }
      // One team failing does not hold the others up.
      Err(e) if ctx.team.is_some() && !is_offline(&e) => tracing::warn!(team = %ctx.space, "team sync failed: {e:#}"),
      Err(e) => return Err(e),
    }
  }
  Ok(out)
}

/// Teams this device still has profiles or folders of but the account is no
/// longer in (removed, left, the team deleted): they go from here.
fn forget_left(teams: &[TeamInfo]) {
  let mine: HashSet<&str> = teams.iter().map(|t| t.id.as_str()).collect();
  let mut here: std::collections::BTreeSet<String> = profiles::store_read().profiles.values().filter_map(|p| p.team.clone()).collect();
  here.extend(profiles::library().groups.into_iter().filter_map(|g| g.team));
  for t in here.into_iter().filter(|t| !mine.contains(t.as_str())) {
    match profiles::forget_team(&t) {
      Ok((true, n)) => {
        tracing::info!(team = %t, profiles = n, "no longer in the team: its profiles were removed here");
        let _ = std::fs::remove_dir_all(state::space_dir(&t));
      }
      Ok((false, _)) => tracing::info!(team = %t, "no longer in the team; its profiles go once they close"),
      Err(e) => tracing::warn!(team = %t, "could not remove the profiles of a team left: {e:#}"),
    }
  }
}

/// A profile deleted from one space but still in another moved there: it
/// stays here (the other space's pass files it).
async fn moved_elsewhere(ctx: &Ctx, all: &[Ctx], kind: &str, id: &str) -> bool {
  for o in all.iter().filter(|o| o.space != ctx.space) {
    if let Ok(v) = o.api.get(&format!("/spaces/{}/objects/{kind}/{id}", o.space)).await {
      if v["deleted"] != json!(true) && v["hidden"] != json!(true) {
        return true;
      }
    }
  }
  false
}

async fn pass_space(ctx: &Ctx, all: &[Ctx], cfg: &Config, full: bool) -> Result<Outcome> {
  let mut st = state::load(&ctx.space);
  st.personal = Some(ctx.team.is_none());
  let mut out = Outcome { again: false, pulled: 0, pushed: 0 };

  // 1. What changed on the server.
  let mut incoming: BTreeMap<String, Value> = BTreeMap::new();
  loop {
    let page = ctx.api.get(&format!("/spaces/{}/changes?since={}", ctx.space, st.seq)).await.map_err(super::api_error)?;
    for it in page["items"].as_array().into_iter().flatten() {
      incoming.insert(format!("{}/{}", it["kind"].as_str().unwrap_or(""), it["id"].as_str().unwrap_or("")), it.clone());
    }
    st.seq = page["seq"].as_i64().unwrap_or(st.seq);
    if page["more"] != json!(true) {
      break;
    }
  }
  // Changes that waited for a profile to close.
  for key in st.waiting.clone() {
    if incoming.contains_key(&key) {
      continue;
    }
    let (kind, id) = key.split_once('/').unwrap_or(("", ""));
    if profiles::is_running(id) {
      continue;
    }
    match ctx.api.get(&format!("/spaces/{}/objects/{kind}/{id}", ctx.space)).await {
      Ok(v) => {
        incoming.insert(key.clone(), v);
      }
      Err(e) if e.is("not_found") => {
        st.waiting.remove(&key);
      }
      Err(e) => return Err(super::api_error(e)),
    }
  }
  let mut remotes = Vec::new();
  for v in incoming.values() {
    match open_item(ctx, v) {
      Ok(r) => remotes.push(r),
      Err(e) => tracing::warn!("could not open a synced object ({}/{}): {e:#}", v["kind"], v["id"]),
    }
  }

  // 2. Merge them in, kind by kind.
  let before = local::snapshot(cfg, ctx.scope());
  let by_key: HashMap<String, &Item> = before.iter().map(|i| (i.key(), i)).collect();
  let mut applied: HashSet<String> = HashSet::new();
  let mut data_in = Vec::new();
  for kind in ctx.kinds() {
    let mut ups: Vec<(String, Value)> = Vec::new();
    let mut rems: Vec<String> = Vec::new();
    for r in remotes.iter().filter(|r| r.kind == *kind) {
      if !kind_on(cfg, kind) || skipped(ctx, cfg, kind, &r.id) {
        continue;
      }
      let key = r.key();
      let rec = st.objects.get(&key).cloned().unwrap_or_default();
      if r.version <= rec.v && !st.waiting.contains(&key) {
        continue;
      }
      if *kind == "data" {
        data_in.push(r.clone());
        continue;
      }
      out.pulled += 1;
      let loc = by_key.get(&key);
      let changed_here = match loc {
        Some(l) => rec.d || rec.v == 0 || l.hash() != rec.h,
        None => rec.v > 0 && !rec.d,
      };
      if r.hidden {
        rems.push(r.id.clone());
        st.objects.remove(&key);
        state::remove_base(&ctx.space, &key);
        continue;
      }
      if r.deleted {
        if loc.is_some() && changed_here && rec.v > 0 {
          // Edited here after it was deleted there: keep it, send it again.
          st.objects.insert(key.clone(), Rec { v: r.version, h: String::new(), d: true });
          st.add_conflict(conflict(&key, loc.map(|l| name_of(kind, &l.body)).unwrap_or_default(), vec![], "local", r.version, &r.by));
        } else {
          if loc.is_some() {
            rems.push(r.id.clone());
          }
          st.objects.insert(key.clone(), Rec { v: r.version, h: String::new(), d: true });
          state::remove_base(&ctx.space, &key);
        }
        continue;
      }
      match loc {
        Some(l) if changed_here && !l.lazy && !has_files(kind) => {
          let base = state::read_base(&ctx.space, &key);
          // Never synced here (a device joining): the account's copy wins,
          // quietly. Otherwise the later edit wins what both changed: when
          // it was made here against when the other reached the server.
          // When this device's time is not known, the other side wins.
          let first = rec.v == 0 && base.is_none();
          let prefer_local = !first && local_is_later(st.edited.get(&key).copied(), &r.updated_at) == Some(true);
          let m = merge::merge3(base.as_ref(), &l.body, &r.body, prefer_local);
          let (mut v, mut other) = (r.version, r.version);
          let mut aside = false;
          if !m.conflicts.is_empty() && !first {
            if !prefer_local {
              // This device's copy goes up as a version of its own before
              // the merged one goes over it: it stays in the history, and
              // the conflict list offers it back.
              match set_aside(ctx, l, r.version).await {
                Aside::Kept(x) => (v, other, aside) = (x, x, true),
                Aside::Refused => {}
                Aside::Failed => {
                  // Merged on a later pass, which reads the change again.
                  st.seq = st.seq.min(r.seq - 1).max(0);
                  out.again = true;
                  continue;
                }
              }
            }
            st.add_conflict(conflict(&key, name_of(kind, &m.value), m.conflicts, if prefer_local { "local" } else { "remote" }, other, &r.by));
          }
          let same = !aside && merge::hash(&m.value) == merge::hash(&r.body);
          ups.push((r.id.clone(), m.value));
          st.objects.insert(key.clone(), Rec { v, h: String::new(), d: false });
          // The base is what the server has now.
          state::write_base(&ctx.space, &key, if aside { &l.body } else { &r.body });
          if same {
            // Nothing of this device's survived: no need to send it back.
            applied.insert(key);
          }
        }
        _ => {
          if loc.is_some() && changed_here && rec.v > 0 {
            // Pictures and files do not merge: the newer side wins.
            if local_is_later(st.edited.get(&key).copied(), &r.updated_at) == Some(true) {
              st.objects.insert(key.clone(), Rec { v: r.version, h: String::new(), d: false });
              st.add_conflict(conflict(&key, name_of(kind, &r.body), vec![String::new()], "local", r.version, &r.by));
              continue;
            }
          }
          ups.push((r.id.clone(), r.body.clone()));
          st.objects.insert(key.clone(), Rec { v: r.version, h: String::new(), d: false });
          state::write_base(&ctx.space, &key, &r.body);
          applied.insert(key);
        }
      }
    }
    // Files first, then the entries that point at them.
    if has_files(kind) {
      let mut ok = Vec::new();
      for (id, mut body) in ups {
        let manifest: Manifest = serde_json::from_value(body["files"].clone()).unwrap_or_default();
        let Some((root, include)) = files_spec(kind, &id, &body) else {
          tracing::warn!("skipped a synced {kind} with a bad folder");
          continue;
        };
        let inc: Vec<&str> = include.iter().map(String::as_str).collect();
        let Some(key) = key_for(ctx, manifest.key_version()) else {
          tracing::warn!("no key for the files of {kind} {id}");
          continue;
        };
        match files::download(&ctx.api, &ctx.space, key, &root, &inc, &manifest, super::progress(&format!("{kind}:{id}"))).await {
          Ok(()) => {
            if let Some(o) = body.as_object_mut() {
              o.remove("files");
            }
            ok.push((id, body));
          }
          Err(e) => {
            tracing::warn!("could not download the files of {kind} {id}: {e:#}");
            st.objects.remove(&local::key_of(kind, &id));
            out.again = true;
          }
        }
      }
      ups = ok;
    }
    // Removals touch only what is still in this space, and not what moved
    // to another of the account's spaces.
    let mut keep = Vec::new();
    for id in rems {
      if !local::belongs(kind, &id, ctx.scope()) || (matches!(*kind, "profile" | "group") && moved_elsewhere(ctx, all, kind, &id).await) {
        continue;
      }
      keep.push(id);
    }
    let waiting = local::apply(kind, ups, keep, ctx.scope())?;
    for id in waiting {
      st.waiting.insert(local::key_of(kind, &id));
    }
  }

  // The local hash of what came in, so it is not sent straight back.
  let after = local::snapshot(cfg, ctx.scope());
  for item in &after {
    let key = item.key();
    if applied.contains(&key) {
      if let Some(rec) = st.objects.get_mut(&key) {
        rec.h = item.hash();
      }
      st.waiting.remove(&key);
    }
  }
  for r in data_in {
    // Held while the data comes in, so a profile opened meanwhile waits for it.
    let _guard = super::data_guard(&r.id).lock_owned().await;
    match data_incoming(ctx, &mut st, &r, false).await {
      Ok(()) => out.pulled += 1,
      Err(e) => {
        tracing::warn!(profile = %r.id, "browser data from sync not taken: {e:#}");
        out.again = true;
      }
    }
  }
  state::save(&ctx.space, &st)?;

  // 3. What changed here.
  let mut seen = HashSet::new();
  for item in &after {
    let key = item.key();
    seen.insert(key.clone());
    if !kind_on(cfg, item.kind) || skipped(ctx, cfg, item.kind, &item.id) {
      continue;
    }
    let rec = st.objects.get(&key).cloned().unwrap_or_default();
    if synced(&rec, &item.hash()) {
      st.edited.remove(&key);
      continue;
    }
    match push(ctx, &mut st, item, &rec).await {
      Ok(true) => {
        out.pushed += 1;
        st.edited.remove(&key);
      }
      Ok(false) => out.again = true,
      Err(e) => {
        state::save(&ctx.space, &st)?;
        return Err(e);
      }
    }
  }
  // Edit times of what is no longer here.
  st.edited.retain(|k, _| seen.contains(k));
  // Deleted here.
  let gone: Vec<(String, Rec)> = st
    .objects
    .iter()
    .filter(|(k, r)| {
      let (kind, id) = k.split_once('/').unwrap_or(("", ""));
      !r.d && r.v > 0 && kind != "data" && kind_on(cfg, kind) && !skipped(ctx, cfg, kind, id) && !seen.contains(*k) && !st.waiting.contains(*k)
    })
    .map(|(k, r)| (k.clone(), r.clone()))
    .collect();
  for (key, rec) in gone {
    let (kind, id) = key.split_once('/').unwrap_or(("", ""));
    match ctx.api.delete(&format!("/spaces/{}/objects/{kind}/{id}?baseVersion={}", ctx.space, rec.v)).await {
      Ok(v) => {
        st.objects.insert(key.clone(), Rec { v: v["version"].as_i64().unwrap_or(rec.v), h: String::new(), d: true });
        state::remove_base(&ctx.space, &key);
        out.pushed += 1;
      }
      Err(e) if e.is("version_conflict") => out.again = true,
      Err(e) if e.is("forbidden") => {
        // Not this person's to delete: it comes back from the team.
        tracing::info!(object = %key, "the team refused a delete; restoring it");
        st.objects.remove(&key);
        st.seq = 0;
        out.again = true;
      }
      Err(e) => {
        state::save(&ctx.space, &st)?;
        return Err(super::api_error(e));
      }
    }
  }
  // Browser data of profiles deleted here or moved to another space.
  let stale: Vec<(String, Rec)> = st
    .objects
    .iter()
    .filter(|(k, r)| {
      k.strip_prefix("data/").is_some_and(|id| !r.d && r.v > 0 && !st.waiting.contains(*k) && profiles::get(id).map_or(true, |p| p.team.as_deref() != ctx.scope()))
    })
    .map(|(k, r)| (k.clone(), r.clone()))
    .collect();
  for (key, rec) in stale {
    let id = &key["data/".len()..];
    match ctx.api.delete(&format!("/spaces/{}/objects/data/{id}?baseVersion={}", ctx.space, rec.v)).await {
      Ok(v) => {
        st.objects.insert(key.clone(), Rec { v: v["version"].as_i64().unwrap_or(rec.v), h: String::new(), d: true });
        state::remove_base(&ctx.space, &key);
      }
      Err(e) if e.is("version_conflict") => out.again = true,
      // Out of reach now (a folder no longer shared with this person).
      Err(e) if e.is("forbidden") || e.is("not_found") => {
        st.objects.insert(key.clone(), Rec { v: rec.v, h: String::new(), d: true });
      }
      Err(e) => tracing::warn!(object = %key, "could not delete old browser data: {e}"),
    }
  }
  state::save(&ctx.space, &st)?;

  // 4. Browser data of profiles that closed or changed.
  if cfg.profiles && cfg.browser_data {
    let list: Vec<(String, String, String, bool)> = profiles::store_read()
      .profiles
      .values()
      .filter(|p| p.team.as_deref() == ctx.scope())
      .map(|p| (p.id.clone(), p.group_id.clone().unwrap_or_default(), p.engine.clone(), p.ephemeral))
      .collect();
    for (id, folder, engine, ephemeral) in list {
      if ephemeral || skipped(ctx, cfg, "data", &id) || profiles::is_running(&id) {
        continue;
      }
      let key = local::key_of("data", &id);
      let changed = full || super::take_dirty(&id) || !st.objects.contains_key(&key);
      // A profile closed while its data could not go up (or whose open
      // failed) still holds its lock here: looked at every pass until it
      // lets go.
      if !changed && !super::is_held(&id) {
        continue;
      }
      let _guard = super::data_guard(&id).lock_owned().await;
      let res = if changed { data_push(ctx, &mut st, &id, &folder, &engine).await } else { Ok(false) };
      // Sent (or nothing to send), or newer elsewhere: nothing here to
      // keep the profile for.
      let release = super::is_held(&id) && res.as_ref().map_or_else(newer_elsewhere, |_| true);
      match res {
        Ok(true) => out.pushed += 1,
        Ok(false) => {}
        Err(e) => {
          tracing::warn!(profile = %id, "could not sync browser data: {e:#}");
          super::mark_dirty(&id);
          out.again = true;
        }
      }
      state::save(&ctx.space, &st)?;
      if release && !profiles::is_running(&id) {
        unlock(ctx, &id, false).await;
      }
    }
  }
  state::save(&ctx.space, &st)?;
  Ok(out)
}

fn conflict(key: &str, name: String, fields: Vec<String>, kept: &str, other: i64, by: &str) -> Conflict {
  let (kind, id) = key.split_once('/').unwrap_or(("", ""));
  Conflict {
    id: uuid::Uuid::new_v4().to_string(),
    at: Utc::now(),
    kind: kind.into(),
    object_id: id.into(),
    name,
    fields,
    kept: kept.into(),
    other_version: other,
    by: by.into(),
  }
}

/// Send one object. Ok(false): changed on the server meanwhile; the next
/// pass merges.
async fn push(ctx: &Ctx, st: &mut SpaceState, item: &Item, rec: &Rec) -> Result<bool> {
  let key = item.key();
  let mut body = item.load()?;
  let mut blobs = Vec::new();
  if let Some(f) = &item.files {
    let prev: Manifest = state::read_base(&ctx.space, &key).and_then(|b| serde_json::from_value(b["files"].clone()).ok()).unwrap_or_default();
    let manifest = files::upload(&ctx.api, &ctx.space, (ctx.key.clone(), ctx.key_version), f.clone(), &prev, super::progress(&key)).await?;
    blobs = manifest.chunks();
    body["files"] = serde_json::to_value(&manifest)?;
  }
  let sealed = ctx.key.seal_object(&ctx.space, item.kind, &item.id, serde_json::to_vec(&body)?.as_slice());
  let req = json!({ "baseVersion": rec.v, "body": crypto::b64(&sealed), "keyVersion": ctx.key_version, "blobs": blobs, "folder": item.folder });
  match ctx.api.put(&format!("/spaces/{}/objects/{}/{}", ctx.space, item.kind, item.id), req).await {
    Ok(v) => {
      st.objects.insert(key.clone(), Rec { v: v["version"].as_i64().unwrap_or(rec.v + 1), h: item.hash(), d: false });
      state::write_base(&ctx.space, &key, &body);
      Ok(true)
    }
    Err(e) if e.is("version_conflict") => {
      // Read the change list again from before it, so the next pass merges.
      tracing::info!(object = %key, "changed elsewhere meanwhile; merging next");
      st.seq = st.seq.min(e.extra()["current"]["seq"].as_i64().unwrap_or(st.seq) - 1).max(0);
      Ok(false)
    }
    Err(e) if e.is("forbidden") => {
      refused(ctx, st, item, rec).await?;
      Ok(true)
    }
    Err(e) => Err(super::api_error(e)),
  }
}

enum Aside {
  /// Sent: the version that holds this device's copy.
  Kept(i64),
  /// The space does not take changes from this person: nothing to keep.
  Refused,
  /// Not sent now (changed again meanwhile, or out of reach).
  Failed,
}

/// Send this device's copy of an object that lost a conflict as a version
/// of its own, on top of `base` (the other side's), before the merged copy
/// goes over it. Objects that merge have no files and are never lazy.
async fn set_aside(ctx: &Ctx, item: &Item, base: i64) -> Aside {
  let Ok(bytes) = serde_json::to_vec(&item.body) else { return Aside::Failed };
  let sealed = ctx.key.seal_object(&ctx.space, item.kind, &item.id, &bytes);
  let req = json!({ "baseVersion": base, "body": crypto::b64(&sealed), "keyVersion": ctx.key_version, "blobs": [], "folder": item.folder, "action": "conflict" });
  match ctx.api.put(&format!("/spaces/{}/objects/{}/{}", ctx.space, item.kind, item.id), req).await {
    Ok(v) => Aside::Kept(v["version"].as_i64().unwrap_or(base + 1)),
    Err(e) if e.is("forbidden") => Aside::Refused,
    Err(e) => {
      tracing::info!(object = %item.key(), "could not keep this device's copy of a conflict yet: {}", super::api_error(e));
      Aside::Failed
    }
  }
}

/// The team did not take a change (the person's role or folders do not
/// allow it): the team's copy comes back here, or what was never the team's
/// goes back to the account's own space.
async fn refused(ctx: &Ctx, st: &mut SpaceState, item: &Item, rec: &Rec) -> Result<()> {
  let key = item.key();
  tracing::warn!(object = %key, team = ?ctx.scope(), "the team refused a change");
  super::refused_notice(item.kind, &item.id);
  if item.kind == "data" {
    // Not sent again until it changes once more.
    st.objects.insert(key, Rec { v: rec.v, h: item.hash(), d: rec.d });
    return Ok(());
  }
  if rec.v == 0 {
    if matches!(item.kind, "profile" | "group") {
      local::back_to_own(item.kind, &item.id)?;
    }
    return Ok(());
  }
  let v = ctx.api.get(&format!("/spaces/{}/objects/{}/{}", ctx.space, item.kind, item.id)).await.map_err(super::api_error)?;
  let r = open_item(ctx, &v)?;
  if r.deleted || r.hidden {
    local::apply(item.kind, Vec::new(), vec![item.id.clone()], ctx.scope())?;
    st.objects.insert(key.clone(), Rec { v: r.version, h: String::new(), d: true });
    state::remove_base(&ctx.space, &key);
    return Ok(());
  }
  local::apply(item.kind, vec![(item.id.clone(), r.body.clone())], Vec::new(), ctx.scope())?;
  let h = local::snapshot(&config(), ctx.scope()).into_iter().find(|i| i.key() == key).map(|i| i.hash()).unwrap_or_default();
  st.objects.insert(key.clone(), Rec { v: r.version, h, d: false });
  state::write_base(&ctx.space, &key, &r.body);
  Ok(())
}

/* ------------------------------------------------------------ browser data */

/// Upload a profile's data if it changed since the last sync.
pub async fn data_push(ctx: &Ctx, st: &mut SpaceState, id: &str, folder: &str, engine: &str) -> Result<bool> {
  let key = local::key_of("data", id);
  let (i, f, e) = (id.to_string(), folder.to_string(), engine.to_string());
  let item = tokio::task::spawn_blocking(move || local::data_item(&i, &f, &e)).await??;
  let rec = st.objects.get(&key).cloned().unwrap_or_default();
  if rec.v > 0 && !rec.d && rec.h == item.hash() {
    return Ok(false);
  }
  if rec.v == 0 && item.files.as_ref().is_none_or(|f| f.is_empty()) {
    // Never opened: nothing to send yet.
    return Ok(false);
  }
  if push(ctx, st, &item, &rec).await? {
    Ok(true)
  } else {
    Err(NewerElsewhere.into())
  }
}

/// The server has browser data newer than what this device last took: the
/// next pass brings it in (and keeps this device's as a version).
#[derive(Debug)]
pub struct NewerElsewhere;

impl std::fmt::Display for NewerElsewhere {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.write_str("the browser data changed on another device meanwhile")
  }
}

impl std::error::Error for NewerElsewhere {}

fn newer_elsewhere(e: &anyhow::Error) -> bool {
  e.is::<NewerElsewhere>()
}

/// Browser data from another device. `starting`: the profile is being
/// opened here (it counts as running but nothing uses the folder yet).
pub async fn data_incoming(ctx: &Ctx, st: &mut SpaceState, r: &Remote, starting: bool) -> Result<()> {
  let key = r.key();
  if r.deleted || r.hidden {
    st.objects.insert(key.clone(), Rec { v: r.version, h: String::new(), d: true });
    st.waiting.remove(&key);
    return Ok(());
  }
  let Ok(p) = profiles::get(&r.id) else {
    // The profile itself has not arrived yet.
    st.waiting.insert(key);
    return Ok(());
  };
  if (!starting && profiles::is_running(&r.id)) || p.ephemeral {
    st.waiting.insert(key);
    return Ok(());
  }
  let (i, f, e) = (p.id.clone(), p.group_id.clone().unwrap_or_default(), p.engine.clone());
  let here = tokio::task::spawn_blocking(move || local::data_item(&i, &f, &e)).await??;
  let rec = st.objects.get(&key).cloned().unwrap_or_default();
  let has_local = here.files.as_ref().is_some_and(|f| !f.is_empty());
  let changed_here = has_local && (rec.v == 0 || rec.d || rec.h != here.hash());
  let manifest: Manifest = serde_json::from_value(r.body["files"].clone()).unwrap_or_default();
  if here.files.as_ref().is_some_and(|f| manifest.matches(f)) {
    // Already the same here (signed in again, or it came another way).
    st.objects.insert(key.clone(), Rec { v: r.version, h: here.hash(), d: false });
    state::write_base(&ctx.space, &key, &r.body);
    st.waiting.remove(&key);
    return Ok(());
  }
  let root = profiles::profile_dir(&r.id);
  let mut target_version = r.version;
  let mut target_body = r.body.clone();
  if changed_here {
    let mine = here.body["at"].as_i64().unwrap_or(0);
    let theirs = r.body["at"].as_i64().unwrap_or(0);
    let base = Rec { v: r.version, ..rec.clone() };
    let up = here;
    if mine > theirs {
      // This device's data is newer: it goes up; theirs stays as a version.
      if !push(ctx, st, &up, &base).await? {
        return Err(anyhow!("the browser data changed again meanwhile"));
      }
      st.add_conflict(conflict(&key, p.name.clone(), vec![String::new()], "local", r.version, &r.by));
      st.waiting.remove(&key);
      return Ok(());
    }
    // Theirs is newer: keep ours as a version, then theirs on top.
    if !push(ctx, st, &up, &base).await? {
      return Err(anyhow!("the browser data changed again meanwhile"));
    }
    let mine_version = st.objects.get(&key).map_or(r.version + 1, |x| x.v);
    let sealed = ctx.key.seal_object(&ctx.space, "data", &r.id, serde_json::to_vec(&r.body)?.as_slice());
    let blobs = manifest.chunks();
    let v = ctx
      .api
      .put(
        &format!("/spaces/{}/objects/data/{}", ctx.space, r.id),
        json!({ "baseVersion": mine_version, "body": crypto::b64(&sealed), "keyVersion": ctx.key_version, "blobs": blobs, "folder": p.group_id.clone().unwrap_or_default() }),
      )
      .await
      .map_err(super::api_error)?;
    target_version = v["version"].as_i64().unwrap_or(mine_version + 1);
    target_body = r.body.clone();
    st.add_conflict(conflict(&key, p.name.clone(), vec![String::new()], "remote", mine_version, "this device"));
  }
  let _busy = profiles::busy_guard(std::slice::from_ref(&r.id)).ok();
  let fkey = key_for(ctx, manifest.key_version()).ok_or_else(|| anyhow!("no key for version {} of the browser data", manifest.key_version()))?;
  files::download(&ctx.api, &ctx.space, fkey, &root, local::DATA_INCLUDE, &manifest, super::progress(&key)).await?;
  let (i, f, e) = (p.id.clone(), p.group_id.clone().unwrap_or_default(), p.engine.clone());
  let now = tokio::task::spawn_blocking(move || local::data_item(&i, &f, &e)).await??;
  st.objects.insert(key.clone(), Rec { v: target_version, h: now.hash(), d: false });
  state::write_base(&ctx.space, &key, &target_body);
  st.waiting.remove(&key);
  profiles::emit_all_changed(std::slice::from_ref(&r.id));
  Ok(())
}

/* ------------------------------------------------------------ open and close */

/// Before a synced profile opens: take its lock (one device at a time) and
/// bring its browser data up to date.
pub async fn before_launch(a: &Account, id: &str) -> Result<()> {
  let p = profiles::get(id)?;
  let ctx = match ctx_for(a, p.team.as_deref()).await {
    Ok(c) => c,
    Err(e) if is_offline(&e) => {
      tracing::warn!(profile = id, "sync server unreachable; opening without the lock");
      return Ok(());
    }
    Err(e) => return Err(e),
  };
  match ctx.api.post(&format!("/spaces/{}/locks/{id}", ctx.space), json!({ "folder": p.group_id.clone().unwrap_or_default() })).await {
    Ok(_) => super::held(id, true),
    Err(e) if e.is("locked") => {
      let h = &e.extra()["holder"];
      // The window words it; the message is who has it.
      let who = [h["deviceName"].as_str().unwrap_or(""), h["userName"].as_str().unwrap_or("")].iter().filter(|s| !s.is_empty()).cloned().collect::<Vec<_>>();
      let who = match who.as_slice() {
        [d, u] => format!("{d} ({u})"),
        [x] => x.to_string(),
        _ => "another device".into(),
      };
      return Err(coded("sync_locked", who));
    }
    Err(ApiError::Network(m)) => {
      tracing::warn!(profile = id, "sync server unreachable ({m}); opening without the lock");
      return Ok(());
    }
    Err(e) => return Err(super::api_error(e)),
  }
  let cfg = config();
  if !(cfg.profiles && cfg.browser_data) || p.ephemeral {
    return Ok(());
  }
  let _guard = super::data_guard(id).lock_owned().await;
  let mut st = state::load(&ctx.space);
  let key = local::key_of("data", id);
  let rec = st.objects.get(&key).cloned().unwrap_or_default();
  match ctx.api.get(&format!("/spaces/{}/objects/data/{id}", ctx.space)).await {
    Ok(v) if v["version"].as_i64().unwrap_or(0) > rec.v || st.waiting.contains(&key) => {
      let r = open_item(&ctx, &v)?;
      super::set_activity(Some(json!({ "kind": "download", "profile": id })));
      let res = data_incoming(&ctx, &mut st, &r, true).await;
      super::set_activity(None);
      state::save(&ctx.space, &st)?;
      res?;
    }
    Ok(_) => {}
    Err(e) if e.is("not_found") || e.is("offline") => {}
    Err(e) => return Err(super::api_error(e)),
  }
  Ok(())
}

/// After it closed: send its data, then free the lock. `failed`: the
/// browser never started (the open does not count in the team's usage).
///
/// When the data cannot go up (offline, or a failure), the lock stays to
/// guard the newest data, which is here; it is no longer renewed (it runs
/// out by itself) and the pass that sends the data frees it. When the
/// server has newer data (another device took the profile over), there is
/// nothing to guard: the lock goes now and the next pass merges.
pub async fn after_close(a: &Account, id: &str, failed: bool) -> Result<()> {
  let cfg = config();
  let team = profiles::get(id).ok().and_then(|p| p.team);
  let ctx = ctx_for(a, team.as_deref()).await?;
  if cfg.profiles && cfg.browser_data && !skipped(&ctx, &cfg, "data", id) {
    if let Ok(p) = profiles::get(id) {
      if !p.ephemeral {
        let _guard = super::data_guard(id).lock_owned().await;
        let mut st = state::load(&ctx.space);
        super::set_activity(Some(json!({ "kind": "upload", "profile": id })));
        let res = data_push(&ctx, &mut st, id, &p.group_id.clone().unwrap_or_default(), &p.engine).await;
        super::set_activity(None);
        state::save(&ctx.space, &st)?;
        match res {
          Ok(_) => {}
          Err(e) if newer_elsewhere(&e) => {
            super::mark_dirty(id);
            tracing::info!(profile = id, "newer browser data on the server; it comes in with the next sync");
          }
          Err(e) => {
            super::mark_dirty(id);
            return Err(e);
          }
        }
      }
    }
  }
  unlock(&ctx, id, failed).await;
  Ok(())
}

/// Let go of a profile's lock: it is no longer open here. Only this
/// session's lock goes (not one another device took meanwhile).
async fn unlock(ctx: &Ctx, id: &str, failed: bool) {
  let q = if failed { "?failed=true" } else { "" };
  if let Err(e) = ctx.api.delete(&format!("/spaces/{}/locks/{id}{q}", ctx.space)).await {
    // Not renewed any more: it runs out by itself.
    tracing::info!(profile = id, "could not free the sync lock: {e}");
  }
  super::held(id, false);
}

pub fn is_offline(e: &anyhow::Error) -> bool {
  e.to_string().starts_with("[sync_offline]")
}

#[cfg(test)]
mod tests {
  use super::*;

  fn team(role: &str, folders: &[&str]) -> TeamInfo {
    TeamInfo {
      id: "t".into(),
      name: "T".into(),
      role: role.into(),
      folders: folders.iter().map(|s| s.to_string()).collect(),
      owner_id: "o".into(),
      key_version: 1,
      no_key: false,
    }
  }

  #[test]
  fn roles_decide_where_profiles_go() {
    assert!(team("owner", &[]).can_file("") && team("admin", &["a"]).can_file("b"));
    assert!(team("member", &[]).can_file("") && team("member", &[]).can_file("x"));
    let limited = team("member", &["a"]);
    assert!(limited.can_file("a") && !limited.can_file("b") && !limited.can_file(""));
    assert!(!team("viewer", &[]).can_file(""));
    assert!(team("admin", &[]).manages() && !team("member", &[]).manages());
  }

  #[test]
  fn the_later_edit_wins_and_an_unknown_time_does_not() {
    let at = |s: &str| DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc);
    // The server's stamps: milliseconds, "Z".
    let theirs = "2026-12-22T10:00:02.500Z";
    // Edited here offline before the other side's edit reached the server.
    assert_eq!(local_is_later(Some(at("2026-12-22T10:00:00Z")), theirs), Some(false));
    assert_eq!(local_is_later(Some(at("2026-12-22T10:00:02.400+00:00")), theirs), Some(false));
    assert_eq!(local_is_later(Some(at("2026-12-22T10:00:02.600+00:00")), theirs), Some(true));
    // Another zone, same moment order.
    assert_eq!(local_is_later(Some(at("2026-12-22T17:00:05+07:00")), theirs), Some(true));
    // Not known here, or a stamp that does not read: neither side assumed later.
    assert_eq!(local_is_later(None, theirs), None);
    assert_eq!(local_is_later(Some(at("2026-12-22T10:00:00Z")), ""), None);
  }

  #[test]
  fn edit_times_survive_in_the_state_and_old_state_still_reads() {
    let old: state::SpaceState = serde_json::from_str(r#"{"seq":5,"objects":{"profile/p":{"v":2,"h":"x","d":false}}}"#).unwrap();
    assert!(old.edited.is_empty() && old.personal.is_none());
    let mut st = old.clone();
    let t = Utc::now();
    st.edited.insert("profile/p".into(), t);
    st.personal = Some(true);
    let back: state::SpaceState = serde_json::from_str(&serde_json::to_string(&st).unwrap()).unwrap();
    assert_eq!(back.edited.get("profile/p"), Some(&t));
    assert_eq!(back.personal, Some(true));
  }

  #[test]
  fn synced_means_sent_as_it_is() {
    assert!(synced(&Rec { v: 3, h: "a".into(), d: false }, "a"));
    assert!(!synced(&Rec { v: 3, h: "a".into(), d: false }, "b"));
    assert!(!synced(&Rec { v: 0, h: "a".into(), d: false }, "a"), "never sent");
    assert!(!synced(&Rec { v: 3, h: "a".into(), d: true }, "a"), "deleted there, kept here");
  }

  #[test]
  fn newer_data_elsewhere_is_told_apart() {
    let e: anyhow::Error = NewerElsewhere.into();
    assert!(newer_elsewhere(&e));
    assert!(newer_elsewhere(&e.context("closing")), "still known under a context");
    assert!(!newer_elsewhere(&anyhow!("[sync_offline] no route")));
    assert_eq!(NewerElsewhere.to_string(), "the browser data changed on another device meanwhile");
  }
}

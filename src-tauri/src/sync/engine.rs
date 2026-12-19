//! One sync pass: take what changed on the server, merge it in, send what
//! changed here; and the parts around opening and closing a profile.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use anyhow::{anyhow, Result};
use chrono::{DateTime, Utc};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde_json::{json, Value};

use super::account::Account;
use super::api::{Api, ApiError};
use super::crypto::{self, SpaceKey};
use super::files::{self, Manifest};
use super::local::{self, Item, KINDS};
use super::merge;
use super::state::{self, Conflict, Rec, SpaceState};
use super::{config, Config};
use crate::profiles::{self, coded};

/// The space this device syncs to, with its key.
#[derive(Clone)]
pub struct Ctx {
  pub api: Api,
  pub space: String,
  pub key: Arc<SpaceKey>,
  pub key_version: i64,
}

/// Space keys this device opened: (space, key version) -> key.
type KeyCache = HashMap<(String, i64), Arc<SpaceKey>>;
static KEYS: Lazy<Mutex<KeyCache>> = Lazy::new(|| Mutex::new(HashMap::new()));
/// When a local change was first seen, for "the newer one wins".
static DIRTY_SINCE: Lazy<Mutex<HashMap<String, DateTime<Utc>>>> = Lazy::new(|| Mutex::new(HashMap::new()));

pub fn forget_keys() {
  KEYS.lock().clear();
}

pub async fn ctx(a: &Account) -> Result<Ctx> {
  let api = a.api();
  let res = api.get("/spaces").await.map_err(super::api_error)?;
  let space = res["spaces"].as_array().into_iter().flatten().find(|s| s["kind"] == json!("personal")).cloned().ok_or_else(|| anyhow!("the account has no personal space"))?;
  let id = space["id"].as_str().unwrap_or("").to_string();
  let version = space["keyVersion"].as_i64().unwrap_or(1);
  let key = space_key(a, &id, &space["keys"], version)?;
  Ok(Ctx { api, space: id, key, key_version: version })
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
    if v == version {
      out = Some(sk);
    }
  }
  out.ok_or_else(|| coded("sync_no_key", "this device cannot open the space's key; sign in again"))
}

fn key_for(ctx: &Ctx, version: i64) -> Option<Arc<SpaceKey>> {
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

fn skipped(cfg: &Config, kind: &str, id: &str) -> bool {
  matches!(kind, "profile" | "preview" | "data") && cfg.skip_profiles.iter().any(|s| s == id)
}

/// An object from the server, opened.
#[derive(Debug, Clone)]
pub struct Remote {
  pub kind: String,
  pub id: String,
  pub version: i64,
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
  Ok(Remote { kind, id, version: v["version"].as_i64().unwrap_or(0), deleted, hidden, body, updated_at: v["updatedAt"].as_str().unwrap_or("").into(), by })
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

pub async fn pass(a: &Account, full: bool) -> Result<Outcome> {
  let cfg = config();
  let ctx = ctx(a).await?;
  let mut st = state::load(&ctx.space);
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
    match open_item(&ctx, v) {
      Ok(r) => remotes.push(r),
      Err(e) => tracing::warn!("could not open a synced object ({}/{}): {e:#}", v["kind"], v["id"]),
    }
  }

  // 2. Merge them in, kind by kind.
  let before = local::snapshot(&cfg);
  let by_key: HashMap<String, &Item> = before.iter().map(|i| (i.key(), i)).collect();
  let mut applied: HashSet<String> = HashSet::new();
  let mut data_in = Vec::new();
  for kind in KINDS {
    let mut ups: Vec<(String, Value)> = Vec::new();
    let mut rems: Vec<String> = Vec::new();
    for r in remotes.iter().filter(|r| r.kind == *kind) {
      if !kind_on(&cfg, kind) || skipped(&cfg, kind, &r.id) {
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
          // quietly. Otherwise the side changed last wins what both changed.
          let first = rec.v == 0 && base.is_none();
          let prefer_local = !first && DIRTY_SINCE.lock().get(&key).is_none_or(|t| t.to_rfc3339() > r.updated_at);
          let m = merge::merge3(base.as_ref(), &l.body, &r.body, prefer_local);
          if !m.conflicts.is_empty() && !first {
            st.add_conflict(conflict(&key, name_of(kind, &m.value), m.conflicts, if prefer_local { "local" } else { "remote" }, r.version, &r.by));
          }
          let same = merge::hash(&m.value) == merge::hash(&r.body);
          ups.push((r.id.clone(), m.value));
          st.objects.insert(key.clone(), Rec { v: r.version, h: String::new(), d: false });
          state::write_base(&ctx.space, &key, &r.body);
          if same {
            // Nothing of this device's survived: no need to send it back.
            applied.insert(key);
          }
        }
        _ => {
          if loc.is_some() && changed_here && rec.v > 0 {
            // Pictures and files do not merge: the newer side wins.
            let local_newer = DIRTY_SINCE.lock().get(&key).is_some_and(|t| t.to_rfc3339() > r.updated_at);
            if local_newer {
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
        match files::download(&ctx.api, &ctx.space, ctx.key.clone(), &root, &inc, &manifest, super::progress(&format!("{kind}:{id}"))).await {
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
    let waiting = local::apply(kind, ups, rems)?;
    for id in waiting {
      st.waiting.insert(local::key_of(kind, &id));
    }
  }

  // The local hash of what came in, so it is not sent straight back.
  let after = local::snapshot(&cfg);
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
    match data_incoming(&ctx, &mut st, &r, false).await {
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
    if !kind_on(&cfg, item.kind) || skipped(&cfg, item.kind, &item.id) {
      continue;
    }
    let rec = st.objects.get(&key).cloned().unwrap_or_default();
    let hash = item.hash();
    if !rec.d && rec.v > 0 && rec.h == hash {
      DIRTY_SINCE.lock().remove(&key);
      continue;
    }
    DIRTY_SINCE.lock().entry(key.clone()).or_insert_with(Utc::now);
    match push(&ctx, &mut st, item, &rec).await {
      Ok(true) => {
        out.pushed += 1;
        DIRTY_SINCE.lock().remove(&key);
      }
      Ok(false) => out.again = true,
      Err(e) => {
        state::save(&ctx.space, &st)?;
        return Err(e);
      }
    }
  }
  // Deleted here.
  let gone: Vec<(String, Rec)> = st
    .objects
    .iter()
    .filter(|(k, r)| {
      let (kind, id) = k.split_once('/').unwrap_or(("", ""));
      !r.d && r.v > 0 && kind != "data" && kind_on(&cfg, kind) && !skipped(&cfg, kind, id) && !seen.contains(*k) && !st.waiting.contains(*k)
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
      Err(e) => {
        state::save(&ctx.space, &st)?;
        return Err(super::api_error(e));
      }
    }
  }
  state::save(&ctx.space, &st)?;

  // 4. Browser data of profiles that closed or changed.
  if cfg.profiles && cfg.browser_data {
    let list: Vec<(String, String, String, bool)> = profiles::store_read().profiles.values().map(|p| (p.id.clone(), p.group_id.clone().unwrap_or_default(), p.engine.clone(), p.ephemeral)).collect();
    for (id, folder, engine, ephemeral) in list {
      if ephemeral || cfg.skip_profiles.contains(&id) || profiles::is_running(&id) {
        continue;
      }
      let key = local::key_of("data", &id);
      if !full && !super::take_dirty(&id) && st.objects.contains_key(&key) {
        continue;
      }
      let _guard = super::data_guard(&id).lock_owned().await;
      match data_push(&ctx, &mut st, &id, &folder, &engine).await {
        Ok(true) => out.pushed += 1,
        Ok(false) => {}
        Err(e) => {
          tracing::warn!(profile = %id, "could not sync browser data: {e:#}");
          super::mark_dirty(&id);
          out.again = true;
        }
      }
      state::save(&ctx.space, &st)?;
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
    let manifest = files::upload(&ctx.api, &ctx.space, ctx.key.clone(), f.clone(), &prev, super::progress(&key)).await?;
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
    Err(e) => Err(super::api_error(e)),
  }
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
    Err(anyhow!("the browser data changed on another device meanwhile"))
  }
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
  files::download(&ctx.api, &ctx.space, ctx.key.clone(), &root, local::DATA_INCLUDE, &manifest, super::progress(&key)).await?;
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
  let ctx = match ctx(a).await {
    Ok(c) => c,
    Err(e) if is_offline(&e) => {
      tracing::warn!(profile = id, "sync server unreachable; opening without the lock");
      return Ok(());
    }
    Err(e) => return Err(e),
  };
  let p = profiles::get(id)?;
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

/// After it closed: send its data, then free the lock.
pub async fn after_close(a: &Account, id: &str) -> Result<()> {
  let cfg = config();
  let ctx = ctx(a).await?;
  if cfg.profiles && cfg.browser_data && !cfg.skip_profiles.iter().any(|s| s == id) {
    if let Ok(p) = profiles::get(id) {
      if !p.ephemeral {
        let _guard = super::data_guard(id).lock_owned().await;
        let mut st = state::load(&ctx.space);
        super::set_activity(Some(json!({ "kind": "upload", "profile": id })));
        let res = data_push(&ctx, &mut st, id, &p.group_id.clone().unwrap_or_default(), &p.engine).await;
        super::set_activity(None);
        state::save(&ctx.space, &st)?;
        if let Err(e) = res {
          super::mark_dirty(id);
          // Keep the lock: it runs out by itself, and the data is newest here.
          return Err(e);
        }
      }
    }
  }
  let _ = ctx.api.delete(&format!("/spaces/{}/locks/{id}", ctx.space)).await;
  super::held(id, false);
  Ok(())
}

pub fn is_offline(e: &anyhow::Error) -> bool {
  e.to_string().starts_with("[sync_offline]")
}

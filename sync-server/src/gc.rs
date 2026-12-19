//! Upkeep every hour: old versions, unused file chunks, daily restore points,
//! expired codes and locks.

use std::collections::HashSet;
use std::time::Duration;

use rusqlite::{params, Connection};
use serde_json::Value;

use crate::error::ApiResult;
use crate::events::Event;
use crate::objects::{blob_path, snapshot_now};
use crate::{util, AppState};

const AUTO_SNAPSHOTS_KEPT: i64 = 7;
const ACTIVITY_DAYS: i64 = 180;
/// A chunk no version uses yet may be mid-upload; it is kept this long.
const UPLOAD_GRACE_SECS: i64 = 24 * 3600;

pub fn start(s: AppState) {
  tokio::spawn(async move {
    let mut tick = tokio::time::interval(Duration::from_secs(3600));
    loop {
      tick.tick().await;
      if let Err(e) = run(&s).await {
        tracing::warn!("upkeep failed: {}", e.message);
      }
    }
  });
}

pub async fn run(s: &AppState) -> ApiResult<()> {
  let state = s.clone();
  let released = s
    .db
    .call(move |c| {
      let now = util::unix();
      c.execute("DELETE FROM device_codes WHERE expires_at < ?1", [now - 60])?;
      c.execute("DELETE FROM invites WHERE used_by IS NULL AND expires_at < ?1", [now - 30 * 86400])?;
      let released: Vec<(String, String)> = {
        let mut st = c.prepare("DELETE FROM locks WHERE expires_at < ?1 RETURNING space_id, object_id")?;
        let rows = st.query_map([now], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<Vec<_>, _>>()?;
        rows
      };
      let cutoff = (chrono::Utc::now() - chrono::Duration::days(ACTIVITY_DAYS)).to_rfc3339();
      c.execute("DELETE FROM activity WHERE at < ?1", [cutoff])?;
      // Locks that ran out: the time ends at the last renewal.
      c.execute("UPDATE usage SET ended = 1 WHERE ended = 0 AND last_at < ?1", [now - crate::objects::LOCK_TTL])?;
      c.execute("DELETE FROM usage WHERE started_at < ?1", [now - ACTIVITY_DAYS * 86400])?;
      let spaces: Vec<String> = {
        let mut st = c.prepare("SELECT id FROM spaces")?;
        let rows = st.query_map([], |r| r.get(0))?.collect::<Result<Vec<_>, _>>()?;
        rows
      };
      for space in spaces {
        auto_snapshot(c, &space)?;
        prune_versions(c, &space, state.cfg.keep_versions as i64, state.cfg.keep_days as i64)?;
        let gone = unused_blobs(c, &space)?;
        for id in &gone {
          let _ = std::fs::remove_file(blob_path(&state, &space, id));
          c.execute("DELETE FROM blobs WHERE space_id = ?1 AND id = ?2", params![space, id])?;
        }
        if !gone.is_empty() {
          tracing::info!(space = %space, chunks = gone.len(), "removed unused file chunks");
        }
      }
      Ok(released)
    })
    .await?;
  for (space, object) in released {
    let _ = s.events.send(Event::lock(&space, &object, None));
  }
  Ok(())
}

fn auto_snapshot(c: &Connection, space: &str) -> rusqlite::Result<()> {
  let seq: i64 = c.query_row("SELECT seq FROM spaces WHERE id = ?1", [space], |r| r.get(0))?;
  let last: Option<(i64, String)> = c
    .query_row("SELECT seq, created_at FROM snapshots WHERE space_id = ?1 AND auto = 1 ORDER BY created_at DESC LIMIT 1", [space], |r| Ok((r.get(0)?, r.get(1)?)))
    .ok();
  let due = match &last {
    None => seq > 0,
    Some((s, at)) => *s < seq && chrono::DateTime::parse_from_rfc3339(at).map_or(true, |t| chrono::Utc::now().signed_duration_since(t) > chrono::Duration::hours(23)),
  };
  if due {
    let owner: String = c.query_row("SELECT owner_id FROM spaces WHERE id = ?1", [space], |r| r.get(0))?;
    snapshot_now(c, space, &owner, "", true)?;
    c.execute(
      "DELETE FROM snapshots WHERE space_id = ?1 AND auto = 1 AND id NOT IN (SELECT id FROM snapshots WHERE space_id = ?1 AND auto = 1 ORDER BY created_at DESC LIMIT ?2)",
      params![space, AUTO_SNAPSHOTS_KEPT],
    )?;
  }
  Ok(())
}

fn pinned(c: &Connection, space: &str) -> rusqlite::Result<HashSet<(String, i64)>> {
  let mut out = HashSet::new();
  let mut st = c.prepare("SELECT map FROM snapshots WHERE space_id = ?1")?;
  for map in st.query_map([space], |r| r.get::<_, String>(0))? {
    if let Ok(Value::Object(m)) = serde_json::from_str::<Value>(&map?) {
      for (k, v) in m {
        out.insert((k, v.as_i64().unwrap_or(0)));
      }
    }
  }
  Ok(out)
}

/// Keep the newest `keep` versions of each object, everything younger than
/// `days`, and whatever a restore point names.
fn prune_versions(c: &Connection, space: &str, keep: i64, days: i64) -> rusqlite::Result<()> {
  let pins = pinned(c, space)?;
  let cutoff = (chrono::Utc::now() - chrono::Duration::days(days)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
  let many: Vec<(String, String)> = {
    let mut st = c.prepare("SELECT kind, id FROM versions WHERE space_id = ?1 GROUP BY kind, id HAVING COUNT(*) > ?2")?;
    let rows = st.query_map(params![space, keep], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<Vec<_>, _>>()?;
    rows
  };
  for (kind, id) in many {
    // Past the newest `keep`, then only those older than the cutoff.
    let old: Vec<i64> = {
      let mut st = c.prepare("SELECT version, updated_at FROM versions WHERE space_id = ?1 AND kind = ?2 AND id = ?3 ORDER BY version DESC LIMIT -1 OFFSET ?4")?;
      let rows = st.query_map(params![space, kind, id, keep], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?.collect::<Result<Vec<_>, _>>()?;
      rows.into_iter().filter(|(_, at)| *at < cutoff).map(|(v, _)| v).collect()
    };
    let key = format!("{kind}/{id}");
    for v in old {
      if !pins.contains(&(key.clone(), v)) {
        c.execute("DELETE FROM versions WHERE space_id = ?1 AND kind = ?2 AND id = ?3 AND version = ?4", params![space, kind, id, v])?;
      }
    }
  }
  Ok(())
}

fn unused_blobs(c: &Connection, space: &str) -> rusqlite::Result<Vec<String>> {
  let mut used = HashSet::new();
  {
    let mut st = c.prepare("SELECT blobs FROM versions WHERE space_id = ?1 AND blobs <> '[]'")?;
    for b in st.query_map([space], |r| r.get::<_, String>(0))? {
      if let Ok(list) = serde_json::from_str::<Vec<String>>(&b?) {
        used.extend(list);
      }
    }
  }
  let mut st = c.prepare("SELECT id FROM blobs WHERE space_id = ?1 AND created_at < ?2")?;
  let rows = st.query_map(params![space, util::unix() - UPLOAD_GRACE_SECS], |r| r.get::<_, String>(0))?;
  let mut out = Vec::new();
  for id in rows {
    let id = id?;
    if !used.contains(&id) {
      out.push(id);
    }
  }
  Ok(out)
}

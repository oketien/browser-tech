//! Logging: daily log files, a live feed for the log viewer, and redaction of
//! secrets (proxy passwords, tokens) before anything is written anywhere.

use std::collections::VecDeque;
use std::fmt::Write as _;
use std::path::PathBuf;

use once_cell::sync::{Lazy, OnceCell};
use parking_lot::Mutex;
use regex::Regex;
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tracing::field::{Field, Visit};
use tracing::{Event, Subscriber};
use tracing_subscriber::layer::{Context, SubscriberExt};
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::{reload, EnvFilter, Layer, Registry};

use crate::paths;

const LIVE_CAPACITY: usize = 2000;
pub const LOG_EVENT: &str = "log://entry";
const FILE_PREFIX: &str = "camou-manager.log";

static LIVE: Lazy<Mutex<VecDeque<LogEntry>>> = Lazy::new(|| Mutex::new(VecDeque::with_capacity(LIVE_CAPACITY)));
static APP: OnceCell<AppHandle> = OnceCell::new();
static FILTER_HANDLE: OnceCell<reload::Handle<EnvFilter, Registry>> = OnceCell::new();
static GUARD: OnceCell<tracing_appender::non_blocking::WorkerGuard> = OnceCell::new();

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
  pub ts: String,
  pub level: String,
  pub target: String,
  pub message: String,
}

static REDACTIONS: Lazy<Vec<(Regex, &'static str)>> = Lazy::new(|| {
  vec![
    // scheme://user:pass@host
    (Regex::new(r"([a-zA-Z][a-zA-Z0-9+.-]*://)([^:/@\s]+):([^@\s/]+)@").unwrap(), "${1}${2}:***@"),
    // host:port:user:pass (common proxy list format)
    (
      Regex::new(r"\b([A-Za-z0-9.-]+\.[A-Za-z0-9-]+|\d{1,3}(?:\.\d{1,3}){3}):(\d{2,5}):([^:\s]+):([^:\s]+)").unwrap(),
      "${1}:${2}:${3}:***",
    ),
    // password=..., "token": "...", api_key: ...
    (
      Regex::new(r#"(?i)("?(?:password|passwd|pwd|pass|token|secret|api[_-]?key|access[_-]?key|private[_-]?key|authorization|cookie)"?\s*[:=]\s*"?)((?:(?:bearer|basic)\s+)?[^"\s,;&}]+)"#)
        .unwrap(),
      "${1}***",
    ),
    // Authorization: Bearer xxx
    (Regex::new(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}").unwrap(), "${1} ***"),
    // GitHub tokens anywhere
    (Regex::new(r"\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}").unwrap(), "${1}***"),
    // AI provider keys (Anthropic, OpenAI and look-alikes)
    (Regex::new(r"\b(sk-ant-[a-z0-9]+-|sk-proj-|sk-)[A-Za-z0-9_-]{16,}").unwrap(), "${1}***"),
    // Webhook addresses carry their secret in the path
    (Regex::new(r"(hooks\.slack\.com/services/|discord(?:app)?\.com/api/webhooks/)[^\s\x22']+").unwrap(), "${1}***"),
    (Regex::new(r"(api\.telegram\.org/bot|\bbot)\d{5,}:[A-Za-z0-9_-]{20,}").unwrap(), "${1}***"),
    // Tunnel links: the part before @ is the password (VLESS, Trojan, SS...),
    // and a VMess link is all secret.
    (Regex::new(r"(?i)\b(vless|trojan|ss|hysteria2?|hy2|tuic)://[^@\s/]+@").unwrap(), "${1}://***@"),
    (Regex::new(r"(?i)\bvmess://[A-Za-z0-9+/=_-]{8,}").unwrap(), "vmess://***"),
    // A share link's key, after # (J3)
    (Regex::new(r"([#&]k=)[A-Za-z0-9_-]{16,}").unwrap(), "${1}***"),
    // A browser's control socket (Playwright, CDP) works for whoever has it.
    (Regex::new(r"(wss?://(?:127\.0\.0\.1|localhost|\[::1\]):\d+/(?:devtools/browser/)?)[0-9A-Fa-f-]{20,}").unwrap(), "${1}***"),
  ]
});

/// Secrets the app knows by value (proxy passwords, tokens, keys), hidden
/// wherever they turn up, whatever the line around them looks like.
static KNOWN: Lazy<parking_lot::RwLock<std::collections::BTreeSet<String>>> = Lazy::new(Default::default);
/// A matcher for all of KNOWN, made again after it grows.
static MATCHER: Lazy<parking_lot::RwLock<Option<aho_corasick::AhoCorasick>>> = Lazy::new(Default::default);
/// Most values remembered: a library of tens of thousands of proxies keeps
/// the first ones rather than slowing every line down.
const KNOWN_MAX: usize = 20_000;

/// Hide `secret` from the log from now on. Short values (and short numbers)
/// are left out: they would hide ordinary words, ports and counts.
pub fn hide(secret: &str) {
  let s = secret.trim();
  let digits = s.chars().all(|c| c.is_ascii_digit());
  if s.chars().count() < 6 || (digits && s.len() < 10) || s.len() > 4096 || s.contains('\n') {
    return;
  }
  if KNOWN.read().contains(s) {
    return;
  }
  let mut known = KNOWN.write();
  if known.len() < KNOWN_MAX && known.insert(s.to_string()) {
    *MATCHER.write() = None;
  }
}

fn hide_known(text: &str) -> String {
  if KNOWN.read().is_empty() {
    return text.to_string();
  }
  if MATCHER.read().is_none() {
    let known = KNOWN.read();
    // Leftmost-longest: a secret that holds another one goes whole.
    let built = aho_corasick::AhoCorasick::builder().match_kind(aho_corasick::MatchKind::LeftmostLongest).build(known.iter());
    *MATCHER.write() = built.ok();
  }
  match MATCHER.read().as_ref() {
    Some(m) => {
      let mut out = String::with_capacity(text.len());
      m.replace_all_with(text, &mut out, |_, _, dst| {
        dst.push_str("***");
        true
      });
      out
    }
    None => text.to_string(),
  }
}

/// Hide secrets in a line of text.
pub fn redact(input: &str) -> String {
  let mut out = hide_known(input);
  for (re, replacement) in REDACTIONS.iter() {
    out = re.replace_all(&out, *replacement).into_owned();
  }
  out
}

/// The file the logger writes to at `now`. tracing-appender's daily rotation
/// names files by the UTC date, not the local one: east of UTC (Vietnam,
/// UTC+7) the two differ from local midnight until 07:00.
fn file_name_at(now: chrono::DateTime<chrono::Utc>) -> String {
  format!("{FILE_PREFIX}.{}", now.format("%Y-%m-%d"))
}

fn current_file_name() -> String {
  file_name_at(chrono::Utc::now())
}

/// Log files from before a secret was known (or before a rule existed) are
/// read again once and rewritten without it. Today's file is left: the
/// logger is writing to it.
pub fn scrub_old_files() {
  let dir = paths::get().logs_dir.clone();
  let marker = dir.join(".scrubbed-v1");
  if marker.exists() {
    return;
  }
  let today = current_file_name();
  let mut changed = 0;
  if let Ok(entries) = std::fs::read_dir(&dir) {
    for entry in entries.flatten() {
      let name = entry.file_name().to_string_lossy().into_owned();
      if !name.starts_with(FILE_PREFIX) || name == today {
        continue;
      }
      let Ok(text) = std::fs::read_to_string(entry.path()) else { continue };
      let clean: String = text.split_inclusive('\n').map(redact).collect();
      if clean != text && paths::write_atomic(&entry.path(), clean.as_bytes()).is_ok() {
        changed += 1;
      }
    }
  }
  let _ = paths::write_atomic(&marker, b"");
  if changed > 0 {
    tracing::info!(files = changed, "removed secrets from older log files");
  }
}

struct MessageVisitor {
  message: String,
  fields: String,
}

impl Visit for MessageVisitor {
  fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
    if field.name() == "message" {
      let _ = write!(self.message, "{value:?}");
    } else {
      let _ = write!(self.fields, " {}={:?}", field.name(), value);
    }
  }
  fn record_str(&mut self, field: &Field, value: &str) {
    if field.name() == "message" {
      self.message.push_str(value);
    } else {
      let _ = write!(self.fields, " {}={}", field.name(), value);
    }
  }
}

/// Feeds the in-memory ring buffer and the frontend's live log view.
struct LiveLayer;

impl<S: Subscriber> Layer<S> for LiveLayer {
  fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
    let mut visitor = MessageVisitor { message: String::new(), fields: String::new() };
    event.record(&mut visitor);
    let entry = LogEntry {
      ts: chrono::Local::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, false),
      level: event.metadata().level().to_string(),
      target: event.metadata().target().to_string(),
      message: redact(&format!("{}{}", visitor.message, visitor.fields)),
    };
    {
      let mut live = LIVE.lock();
      if live.len() == LIVE_CAPACITY {
        live.pop_front();
      }
      live.push_back(entry.clone());
    }
    if let Some(app) = APP.get() {
      let _ = app.emit(LOG_EVENT, &entry);
    }
  }
}

/// A writer that redacts each formatted line before it reaches the file.
struct RedactingWriter<W: std::io::Write>(W);

impl<W: std::io::Write> std::io::Write for RedactingWriter<W> {
  fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
    let text = String::from_utf8_lossy(buf);
    self.0.write_all(redact(&text).as_bytes())?;
    Ok(buf.len())
  }
  fn flush(&mut self) -> std::io::Result<()> {
    self.0.flush()
  }
}

fn filter_for(level: &str) -> EnvFilter {
  let level = match level {
    "trace" => "trace",
    "debug" => "debug",
    _ => "info",
  };
  // Our own crate at the chosen level, everything else at warn.
  EnvFilter::new(format!("warn,camou_manager_lib={level},camou_manager={level}"))
}

pub fn init(level: &str) {
  let logs_dir = paths::get().logs_dir.clone();
  let appender = tracing_appender::rolling::Builder::new()
    .rotation(tracing_appender::rolling::Rotation::DAILY)
    .filename_prefix(FILE_PREFIX)
    .build(&logs_dir)
    .expect("logs folder is writable");
  let (non_blocking, guard) = tracing_appender::non_blocking(appender);
  let _ = GUARD.set(guard);

  let (filter, handle) = reload::Layer::new(filter_for(level));
  let _ = FILTER_HANDLE.set(handle);

  let file_layer = tracing_subscriber::fmt::layer()
    .with_ansi(false)
    .with_target(true)
    .with_timer(tracing_subscriber::fmt::time::ChronoLocal::rfc_3339())
    .with_writer(move || RedactingWriter(non_blocking.clone()));

  let stderr_layer = cfg!(debug_assertions).then(|| tracing_subscriber::fmt::layer().with_writer(|| RedactingWriter(std::io::stderr())));

  let _ = tracing_subscriber::registry()
    .with(filter)
    .with(file_layer)
    .with(stderr_layer)
    .with(LiveLayer)
    .try_init();

  std::panic::set_hook(Box::new(|info| {
    tracing::error!(target: "camou_manager_lib::panic", "panic: {info}");
  }));
}

pub fn attach_app(app: AppHandle) {
  let _ = APP.set(app);
}

pub fn set_level(level: &str) {
  if let Some(handle) = FILTER_HANDLE.get() {
    let _ = handle.reload(filter_for(level));
  }
}

pub fn live_entries() -> Vec<LogEntry> {
  LIVE.lock().iter().cloned().collect()
}

pub fn log_from_frontend(level: &str, message: &str) {
  let message = redact(message);
  match level {
    "error" => tracing::error!(target: "camou_manager_lib::ui", "{message}"),
    "warn" => tracing::warn!(target: "camou_manager_lib::ui", "{message}"),
    "debug" => tracing::debug!(target: "camou_manager_lib::ui", "{message}"),
    _ => tracing::info!(target: "camou_manager_lib::ui", "{message}"),
  }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogFile {
  pub name: String,
  pub size: u64,
  pub modified: String,
}

pub fn log_files() -> Vec<LogFile> {
  let mut files: Vec<LogFile> = std::fs::read_dir(&paths::get().logs_dir)
    .into_iter()
    .flatten()
    .flatten()
    .filter(|e| e.file_name().to_string_lossy().starts_with(FILE_PREFIX))
    .filter_map(|e| {
      let meta = e.metadata().ok()?;
      let modified: chrono::DateTime<chrono::Local> = meta.modified().ok()?.into();
      Some(LogFile {
        name: e.file_name().to_string_lossy().into_owned(),
        size: meta.len(),
        modified: modified.to_rfc3339(),
      })
    })
    .collect();
  files.sort_by(|a, b| b.name.cmp(&a.name));
  files
}

fn log_path(name: &str) -> Option<PathBuf> {
  // Only plain file names from the logs folder; no path tricks.
  if name.contains(['/', '\\']) || name.contains("..") || !name.starts_with(FILE_PREFIX) {
    return None;
  }
  Some(paths::get().logs_dir.join(name))
}

/// The last `max_lines` lines of a log file.
pub fn read_log_file(name: &str, max_lines: usize) -> anyhow::Result<Vec<String>> {
  let path = log_path(name).ok_or_else(|| anyhow::anyhow!("invalid log file name"))?;
  let text = std::fs::read_to_string(path)?;
  let lines: Vec<&str> = text.lines().collect();
  let start = lines.len().saturating_sub(max_lines);
  Ok(lines[start..].iter().map(|l| l.to_string()).collect())
}

/// Delete log files older than `days`.
pub fn prune(days: u32) {
  let cutoff = std::time::SystemTime::now() - std::time::Duration::from_secs(u64::from(days) * 86_400);
  for entry in std::fs::read_dir(&paths::get().logs_dir).into_iter().flatten().flatten() {
    let is_log = entry.file_name().to_string_lossy().starts_with(FILE_PREFIX);
    let old = entry.metadata().and_then(|m| m.modified()).is_ok_and(|t| t < cutoff);
    if is_log && old {
      let _ = std::fs::remove_file(entry.path());
    }
  }
}

pub fn clear_files() -> usize {
  let today = current_file_name();
  let mut removed = 0;
  for entry in std::fs::read_dir(&paths::get().logs_dir).into_iter().flatten().flatten() {
    let name = entry.file_name().to_string_lossy().into_owned();
    // Today's file is open for writing; empty it instead of deleting it
    // (deleted, the logger would go on writing into a file no one can see).
    if name.starts_with(FILE_PREFIX) {
      if name == today {
        let _ = std::fs::write(entry.path(), b"");
      } else if std::fs::remove_file(entry.path()).is_ok() {
        removed += 1;
      }
    }
  }
  LIVE.lock().clear();
  removed
}

#[cfg(test)]
mod tests {
  use super::{file_name_at, redact, FILE_PREFIX};

  #[test]
  fn the_current_file_follows_the_utc_date_like_the_appender() {
    use chrono::TimeZone;
    // 06:30 on the 23rd in Vietnam is still the 22nd in UTC.
    let hanoi = chrono::FixedOffset::east_opt(7 * 3600).unwrap();
    let local = hanoi.with_ymd_and_hms(2026, 12, 23, 6, 30, 0).unwrap();
    assert_eq!(file_name_at(local.with_timezone(&chrono::Utc)), format!("{FILE_PREFIX}.2026-12-22"));
    // 20:00 on the 22nd at UTC-12 is already the 23rd in UTC.
    let west = chrono::FixedOffset::west_opt(12 * 3600).unwrap();
    let local = west.with_ymd_and_hms(2026, 12, 22, 20, 0, 0).unwrap();
    assert_eq!(file_name_at(local.with_timezone(&chrono::Utc)), format!("{FILE_PREFIX}.2026-12-23"));
  }

  #[test]
  fn redacts_url_credentials() {
    assert_eq!(redact("socks5://bob:hunter2@1.2.3.4:1080"), "socks5://bob:***@1.2.3.4:1080");
    assert_eq!(redact("using ghp_abcdefghijklmnopqrstuvwxyz0123 now"), "using ghp_*** now");
  }

  #[test]
  fn redacts_proxy_list_format() {
    assert_eq!(redact("proxy 1.2.3.4:8080:bob:hunter2 ok"), "proxy 1.2.3.4:8080:bob:*** ok");
    assert_eq!(redact("gate.example.com:7000:user-1:pa55"), "gate.example.com:7000:user-1:***");
  }

  #[test]
  fn redacts_ai_keys_and_webhooks() {
    assert_eq!(redact("key sk-ant-api03-AbCdEfGhIjKlMnOpQrStUv"), "key sk-ant-api03-***");
    assert_eq!(redact("x sk-proj-AbCdEfGhIjKlMnOpQrStUv y"), "x sk-proj-*** y");
    assert_eq!(redact("https://hooks.slack.com/services/T000/B000/XXXX failed"), "https://hooks.slack.com/services/*** failed");
    assert_eq!(redact("https://discord.com/api/webhooks/123/abc"), "https://discord.com/api/webhooks/***");
    assert_eq!(redact("https://api.telegram.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/sendMessage"), "https://api.telegram.org/bot***/sendMessage");
  }

  #[test]
  fn redacts_key_values_and_bearer() {
    assert_eq!(redact(r#"{"password": "abc", "x": 1}"#), r#"{"password": "***", "x": 1}"#);
    assert_eq!(redact("token=abcdef&x=1"), "token=***&x=1");
    assert_eq!(redact("Authorization: Bearer abcdefghijk"), "Authorization: ***");
  }

  #[test]
  fn redacts_known_values_tunnels_and_share_keys() {
    super::hide("p4ss word!");
    super::hide("1234");
    assert_eq!(redact("login failed for bob p4ss word! at 10:00"), "login failed for bob *** at 10:00");
    assert_eq!(redact("port 1234 open"), "port 1234 open");
    assert_eq!(redact("vless://5f1c2d3e-aaaa@host:443?x=1"), "vless://***@host:443?x=1");
    assert_eq!(redact("vmess://eyJhZGQiOiJ4In0= next"), "vmess://*** next");
    assert_eq!(redact("https://s.example/s/ab#k=QGJcomUNyGmqHp3dfI2zXtctkDAV"), "https://s.example/s/ab#k=***");
    assert_eq!(redact("ws://127.0.0.1:41851/2bb1564982401558d5a42e028f5c16c9"), "ws://127.0.0.1:41851/***");
  }

  #[test]
  fn leaves_plain_text_alone() {
    assert_eq!(redact("opened profile Shop 1 in 2.3s"), "opened profile Shop 1 in 2.3s");
  }
}

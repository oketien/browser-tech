//! The engine sidecar: a Node.js process running camoucore (engine/dist/main.js),
//! spoken to over JSON-RPC on stdio.
//!
//! Started on first use and again after it stops; requests wait for it. Its
//! events (download progress) are re-emitted to the window, its log lines go
//! to our log.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use once_cell::sync::OnceCell;
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, Command};
use tokio::sync::{oneshot, Mutex as AsyncMutex};

use crate::{paths, settings};

/// Answers the engine's own questions (an agent's tool calls). Boxed: the
/// answer may call the engine again, which a plain async fn cannot name.
pub type HostFn = fn(String, Value) -> std::pin::Pin<Box<dyn std::future::Future<Output = anyhow::Result<Value>> + Send>>;
static HOST: OnceCell<HostFn> = OnceCell::new();

pub fn set_host(f: HostFn) {
  let _ = HOST.set(f);
}

pub const EVENT: &str = "engine://event";
pub const STATUS_EVENT: &str = "engine://status";
const MIN_NODE: (u32, u32) = (22, 15);

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineStatus {
  pub running: bool,
  pub node_path: Option<String>,
  pub node_version: Option<String>,
  pub script: Option<String>,
  pub pid: Option<u32>,
  pub error: Option<String>,
  pub restarts: u32,
  pub started_at: Option<String>,
}

/// An engine reply: the result, or (code, message).
type Reply = Result<Value, (String, String)>;

struct Running {
  stdin: Arc<AsyncMutex<ChildStdin>>,
  kill: Option<oneshot::Sender<()>>,
  generation: u64,
}

pub struct Engine {
  app: AppHandle,
  running: AsyncMutex<Option<Running>>,
  pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Reply>>>>,
  status: Arc<Mutex<EngineStatus>>,
  next_id: AtomicU64,
  generation: AtomicU64,
  /// Listeners for engine events inside the app (the update scheduler).
  listeners: Arc<Mutex<Vec<Box<dyn Fn(&Value) + Send + Sync>>>>,
}

static ENGINE: OnceCell<Arc<Engine>> = OnceCell::new();

pub fn init(app: &AppHandle) {
  let _ = ENGINE.set(Arc::new(Engine {
    app: app.clone(),
    running: AsyncMutex::new(None),
    pending: Arc::new(Mutex::new(HashMap::new())),
    status: Arc::new(Mutex::new(EngineStatus::default())),
    next_id: AtomicU64::new(1),
    generation: AtomicU64::new(0),
    listeners: Arc::new(Mutex::new(Vec::new())),
  }));
}

pub fn get() -> Arc<Engine> {
  ENGINE.get().expect("engine::init runs at startup").clone()
}

/* ----------------------------------------------------------- finding node */

fn node_file_name() -> &'static str {
  if cfg!(windows) {
    "node.exe"
  } else {
    "node"
  }
}

fn find_in_path(name: &str) -> Option<PathBuf> {
  let path = std::env::var_os("PATH")?;
  std::env::split_paths(&path).map(|d| d.join(name)).find(|p| p.is_file())
}

/// Node.js: the settings override, the copy bundled with the app, then PATH.
fn node_candidates(app: &AppHandle) -> Vec<PathBuf> {
  let mut out = Vec::new();
  let custom = settings::get().node_path;
  if !custom.trim().is_empty() {
    out.push(PathBuf::from(custom.trim()));
  }
  // Packaged builds: camou-node sits next to the app (tauri.release.conf.json).
  if let Some(dir) = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf)) {
    out.push(dir.join(if cfg!(windows) { "camou-node.exe" } else { "camou-node" }));
  }
  if let Ok(res) = app.path().resource_dir() {
    out.push(res.join("engine").join("node").join(node_file_name()));
  }
  if let Some(p) = find_in_path(node_file_name()) {
    out.push(p);
  }
  // Common install spots a GUI session's PATH can miss.
  #[cfg(unix)]
  for extra in ["/usr/local/bin/node", "/opt/homebrew/bin/node", "/usr/bin/node"] {
    out.push(PathBuf::from(extra));
  }
  out
}

fn parse_node_version(text: &str) -> Option<(u32, u32, u32)> {
  let v = text.trim().trim_start_matches('v');
  let mut parts = v.split('.').map(|p| p.parse::<u32>().ok());
  Some((parts.next()??, parts.next()??, parts.next().flatten().unwrap_or(0)))
}

async fn node_version(node: &Path) -> Option<String> {
  let mut cmd = Command::new(node);
  cmd.arg("--version").stdin(Stdio::null()).stderr(Stdio::null());
  hide_console(&mut cmd);
  let out = tokio::time::timeout(Duration::from_secs(10), cmd.output()).await.ok()?.ok()?;
  out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

async fn pick_node(app: &AppHandle) -> Result<(PathBuf, String), String> {
  let mut seen = Vec::new();
  for candidate in node_candidates(app) {
    if !candidate.is_file() || seen.contains(&candidate) {
      continue;
    }
    seen.push(candidate.clone());
    if let Some(version) = node_version(&candidate).await {
      if let Some((major, minor, _)) = parse_node_version(&version) {
        if (major, minor) >= MIN_NODE {
          return Ok((candidate, version));
        }
        tracing::warn!(node = %candidate.display(), %version, "Node.js too old for the engine");
      }
    }
  }
  Err(format!(
    "Node.js {}.{} or newer was not found. Install it, or set its path in Settings.",
    MIN_NODE.0, MIN_NODE.1
  ))
}

/// engine/dist/main.js: bundled with the app, or the source tree in development.
fn engine_script(app: &AppHandle) -> Option<PathBuf> {
  let mut candidates = Vec::new();
  if let Ok(res) = app.path().resource_dir() {
    candidates.push(res.join("engine").join("dist").join("main.js"));
  }
  if cfg!(debug_assertions) {
    candidates.push(PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../engine/dist/main.js")));
  }
  candidates.into_iter().find(|p| p.is_file())
}

#[allow(unused_variables)]
fn hide_console(cmd: &mut Command) {
  #[cfg(windows)]
  {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW);
  }
}

/* --------------------------------------------------------------- engine */

impl Engine {
  pub fn status(&self) -> EngineStatus {
    self.status.lock().clone()
  }

  fn set_status(&self, f: impl FnOnce(&mut EngineStatus)) {
    let snapshot = {
      let mut s = self.status.lock();
      f(&mut s);
      s.clone()
    };
    let _ = self.app.emit(STATUS_EVENT, snapshot);
  }

  pub fn on_event(&self, f: impl Fn(&Value) + Send + Sync + 'static) {
    self.listeners.lock().push(Box::new(f));
  }

  /// The running engine's stdin, starting it first if needed.
  async fn ensure_started(&self) -> Result<Arc<AsyncMutex<ChildStdin>>, String> {
    let mut running = self.running.lock().await;
    if let Some(r) = running.as_ref() {
      return Ok(r.stdin.clone());
    }
    let started = self.spawn().await;
    match started {
      Ok(r) => {
        let stdin = r.stdin.clone();
        *running = Some(r);
        Ok(stdin)
      }
      Err(e) => {
        self.set_status(|s| {
          s.running = false;
          s.error = Some(e.clone());
        });
        Err(e)
      }
    }
  }

  async fn spawn(&self) -> Result<Running, String> {
    let (node, version) = pick_node(&self.app).await?;
    let script = engine_script(&self.app).ok_or("the engine files are missing from this installation")?;
    let p = paths::get();
    let s = settings::get();
    let engine_cache = p.cache_dir.join("engine");
    let _ = std::fs::create_dir_all(&engine_cache);

    let mut cmd = Command::new(&node);
    cmd
      .arg("--disable-warning=ExperimentalWarning")
      .arg(&script)
      .current_dir(script.parent().and_then(Path::parent).unwrap_or(Path::new(".")))
      .env("CAMOU_DATA_DIR", &p.root)
      .env("CAMOU_BROWSERS_DIR", &p.browsers_dir)
      .env("CAMOU_TMP_DIR", &p.temp_dir)
      .env("CAMOU_CACHE_DIR", &p.cache_dir)
      .env("NODE_ENV", "production")
      // The fingerprint model (fpgen), on every OS in our own cache.
      .env("FPGEN_DATA_DIR", engine_cache.join("fpgen"))
      .stdin(Stdio::piped())
      .stdout(Stdio::piped())
      .stderr(Stdio::piped())
      .kill_on_drop(true);
    // camoucore keeps the GeoIP database under the user cache folder; point it
    // into our data so launches and the UI share one copy (portable too).
    // macOS has no override short of HOME: there it stays in
    // ~/Library/Caches/camoucore, still shared by the UI and launches.
    #[cfg(target_os = "linux")]
    cmd.env("XDG_CACHE_HOME", &engine_cache);
    #[cfg(windows)]
    cmd.env("LOCALAPPDATA", &engine_cache);
    if !s.telemetry_enabled {
      for key in ["CAMOUCAT_TELEMETRY", "CAMOUWOLF_TELEMETRY", "CAMOUFOX_TELEMETRY"] {
        cmd.env(key, "0");
      }
    }
    if !s.github_token.trim().is_empty() {
      cmd.env("GITHUB_TOKEN", s.github_token.trim());
    }
    hide_console(&mut cmd);

    let mut child = cmd.spawn().map_err(|e| format!("could not start the engine: {e}"))?;
    let pid = child.id();
    let stdin = child.stdin.take().ok_or("engine stdin unavailable")?;
    let stdout = child.stdout.take().ok_or("engine stdout unavailable")?;
    let stderr = child.stderr.take().ok_or("engine stderr unavailable")?;
    let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;

    // Replies, events and log lines.
    let pending = self.pending.clone();
    let app = self.app.clone();
    let listeners = self.listeners.clone();
    tokio::spawn(async move {
      let mut lines = BufReader::new(stdout).lines();
      while let Ok(Some(line)) = lines.next_line().await {
        let Ok(msg) = serde_json::from_str::<Value>(&line) else {
          tracing::debug!(target: "camou_manager_lib::engine", "stdout: {line}");
          continue;
        };
        if let Some(id) = msg.get("id").and_then(Value::as_u64) {
          if let Some(tx) = pending.lock().remove(&id) {
            let reply = match msg.get("error") {
              Some(err) => Err((
                err.get("code").and_then(Value::as_str).unwrap_or("error").to_string(),
                err.get("message").and_then(Value::as_str).unwrap_or("engine error").to_string(),
              )),
              None => Ok(msg.get("result").cloned().unwrap_or(Value::Null)),
            };
            let _ = tx.send(reply);
          }
          continue;
        }
        let params = msg.get("params").cloned().unwrap_or(Value::Null);
        match msg.get("method").and_then(Value::as_str) {
          Some("host") => {
            // The engine asks the app (an agent's tool call); answered when done.
            tokio::spawn(async move {
              let call = params["call"].clone();
              let name = params["name"].as_str().unwrap_or("").to_string();
              let Some(host) = HOST.get() else { return };
              let reply = match host(name, params["params"].clone()).await {
                Ok(result) => json!({ "call": call, "result": result }),
                Err(e) => {
                  let (code, message) = crate::api::split_code(&format!("{e:#}"));
                  json!({ "call": call, "error": { "code": code, "message": message } })
                }
              };
              get().send("host.reply", reply).await;
            });
          }
          Some("event") => {
            let _ = app.emit(EVENT, &params);
            for f in listeners.lock().iter() {
              f(&params);
            }
          }
          Some("log") => {
            let text = params.get("message").and_then(Value::as_str).unwrap_or("");
            match params.get("level").and_then(Value::as_str) {
              Some("error") => tracing::error!(target: "camou_manager_lib::engine", "{text}"),
              Some("warn") => tracing::warn!(target: "camou_manager_lib::engine", "{text}"),
              Some("debug") => tracing::debug!(target: "camou_manager_lib::engine", "{text}"),
              _ => tracing::info!(target: "camou_manager_lib::engine", "{text}"),
            }
          }
          _ => {}
        }
      }
    });
    tokio::spawn(async move {
      let mut lines = BufReader::new(stderr).lines();
      while let Ok(Some(line)) = lines.next_line().await {
        if !line.trim().is_empty() {
          tracing::debug!(target: "camou_manager_lib::engine", "stderr: {line}");
        }
      }
    });

    // Watch for exit; a kill request ends it early.
    let (kill_tx, kill_rx) = oneshot::channel::<()>();
    let engine = get();
    tokio::spawn(async move {
      let status = tokio::select! {
        status = child.wait() => status.ok(),
        _ = kill_rx => {
          let _ = child.start_kill();
          child.wait().await.ok()
        }
      };
      engine.on_exit(generation, status.and_then(|s| s.code())).await;
    });

    let started_at = chrono::Local::now().to_rfc3339();
    self.set_status(|st| {
      st.running = true;
      st.error = None;
      st.pid = pid;
      st.node_path = Some(node.display().to_string());
      st.node_version = Some(version.clone());
      st.script = Some(script.display().to_string());
      st.started_at = Some(started_at);
    });
    tracing::info!(node = %node.display(), %version, pid, "engine started");
    Ok(Running { stdin: Arc::new(AsyncMutex::new(stdin)), kill: Some(kill_tx), generation })
  }

  async fn on_exit(&self, generation: u64, code: Option<i32>) {
    let mut running = self.running.lock().await;
    if running.as_ref().is_some_and(|r| r.generation == generation) {
      *running = None;
    }
    drop(running);
    // Every request still waiting fails now rather than at its timeout.
    for (_, tx) in self.pending.lock().drain() {
      let _ = tx.send(Err(("engine_stopped".into(), "the engine stopped".into())));
    }
    // Browsers the engine ran went with it.
    let event = json!({ "type": "engine-exit", "code": code });
    for f in self.listeners.lock().iter() {
      f(&event);
    }
    let expected = code == Some(0);
    if !expected {
      tracing::warn!(?code, "engine exited");
    }
    self.set_status(|s| {
      s.running = false;
      s.pid = None;
      if !expected {
        s.restarts += 1;
        s.error = Some(format!("the engine stopped (exit code {})", code.map_or("none".into(), |c| c.to_string())));
      }
    });
  }

  /// Send a message that gets no reply (the answer to a host call).
  pub async fn send(&self, method: &str, params: Value) {
    let stdin = match self.running.lock().await.as_ref() {
      Some(r) => r.stdin.clone(),
      None => return,
    };
    let line = format!("{}\n", json!({ "method": method, "params": params }));
    let mut stdin = stdin.lock().await;
    if let Err(e) = stdin.write_all(line.as_bytes()).await.and(stdin.flush().await) {
      tracing::warn!("could not answer the engine: {e}");
    }
  }

  /// Call an engine method and wait for its reply.
  pub async fn call(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
    self.call_coded(method, params, timeout).await.map_err(|(_, message)| message)
  }

  /// Like `call`, with the engine's error code: ("running", "the profile is already open").
  pub async fn call_coded(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, (String, String)> {
    let stdin = self.ensure_started().await.map_err(|e| ("engine_stopped".to_string(), e))?;
    let id = self.next_id.fetch_add(1, Ordering::SeqCst);
    let (tx, rx) = oneshot::channel();
    self.pending.lock().insert(id, tx);
    let line = format!("{}\n", json!({ "id": id, "method": method, "params": params }));
    {
      let mut stdin = stdin.lock().await;
      if let Err(e) = stdin.write_all(line.as_bytes()).await.and(stdin.flush().await) {
        self.pending.lock().remove(&id);
        return Err(("engine_stopped".into(), format!("could not reach the engine: {e}")));
      }
    }
    let started = Instant::now();
    match tokio::time::timeout(timeout, rx).await {
      Ok(Ok(reply)) => {
        tracing::debug!(method, ms = started.elapsed().as_millis() as u64, ok = reply.is_ok(), "engine call");
        reply
      }
      Ok(Err(_)) => Err(("engine_stopped".into(), "the engine stopped".into())),
      Err(_) => {
        self.pending.lock().remove(&id);
        Err(("timeout".into(), format!("the engine did not answer {method} in {} s", timeout.as_secs())))
      }
    }
  }

  /// Stop the engine; the next call starts a fresh one.
  pub async fn stop(&self) {
    let mut running = self.running.lock().await;
    if let Some(mut r) = running.take() {
      // Closing stdin asks it to exit; the kill is the fallback.
      drop(r.stdin);
      if let Some(kill) = r.kill.take() {
        tokio::spawn(async move {
          tokio::time::sleep(Duration::from_secs(3)).await;
          let _ = kill.send(());
        });
      }
    }
  }

  pub async fn restart(&self) -> Result<EngineStatus, String> {
    self.stop().await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    self.ensure_started().await?;
    Ok(self.status())
  }
}

/// Engine methods the window may call, and how long each may take.
pub fn allowed(method: &str) -> Option<Duration> {
  match method {
    "engine.info" | "engine.ping" => Some(Duration::from_secs(30)),
    "browsers.available" | "browsers.checkUpdates" => Some(Duration::from_secs(120)),
    "browsers.installed" | "browsers.install" | "browsers.cancel" | "browsers.remove" | "browsers.verify" | "browsers.jobs" => {
      Some(Duration::from_secs(120))
    }
    "geoip.sources" | "geoip.status" | "geoip.activate" => Some(Duration::from_secs(30)),
    "geoip.lookup" => Some(Duration::from_secs(60)),
    "geoip.update" => Some(Duration::from_secs(1800)),
    // The first draw may download the fingerprint model.
    "fingerprint.osTargets" | "fingerprint.inspect" | "fingerprint.presets" | "fingerprint.properties" => Some(Duration::from_secs(30)),
    "fingerprint.generate" => Some(Duration::from_secs(180)),
    "profileData.clear" | "profileData.usage" => Some(Duration::from_secs(300)),
    // Status may ask GitHub for the newest releases; an install downloads one.
    "tools.status" => Some(Duration::from_secs(60)),
    "tools.install" => Some(Duration::from_secs(900)),
    "tools.remove" => Some(Duration::from_secs(30)),
    // Pure text work: parsing and writing cookie files, the sign-in sites.
    "cookies.format" | "cookies.sites" | "transfer.parseCookies" => Some(Duration::from_secs(60)),
    _ => None,
  }
}

#[cfg(test)]
mod tests {
  use super::{allowed, parse_node_version};

  #[test]
  fn parses_node_versions() {
    assert_eq!(parse_node_version("v22.15.0\n"), Some((22, 15, 0)));
    assert_eq!(parse_node_version("v24.1"), Some((24, 1, 0)));
    assert_eq!(parse_node_version("garbage"), None);
  }

  #[test]
  fn only_known_methods_pass() {
    assert!(allowed("browsers.install").is_some());
    assert!(allowed("geoip.update").is_some());
    assert!(allowed("process.exit").is_none());
    assert!(allowed("browsers.").is_none());
  }
}

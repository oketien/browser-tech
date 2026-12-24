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
/// How long a stopped engine gets to exit by itself before it is killed.
const STOP_GRACE: Duration = Duration::from_secs(3);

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
  /// The Node.js path in Settings could not be used; the engine runs on
  /// another one (`node_path`) or not at all.
  pub node_path_problem: Option<NodePathProblem>,
}

/// Why the Node.js named in Settings is not the one running the engine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodePathProblem {
  pub path: String,
  /// "missing" (no file there), "not_node" (it does not answer --version
  /// like Node.js) or "too_old".
  pub reason: String,
  pub version: Option<String>,
}

/// An engine reply: the result, or (code, message).
type Reply = Result<Value, (String, String)>;

struct Running {
  stdin: Arc<AsyncMutex<ChildStdin>>,
  kill: Option<oneshot::Sender<()>>,
  /// Resolves once the process is gone and its exit was handled.
  exited: Option<oneshot::Receiver<()>>,
  generation: u64,
}

/// Requests waiting for a reply: id -> (the engine generation it went to, where the reply goes).
type Pending = HashMap<u64, (u64, oneshot::Sender<Reply>)>;

pub struct Engine {
  app: AppHandle,
  running: AsyncMutex<Option<Running>>,
  pending: Arc<Mutex<Pending>>,
  status: Arc<Mutex<EngineStatus>>,
  next_id: AtomicU64,
  generation: AtomicU64,
  /// The generation of the engine that is up and current; 0 for none. An
  /// engine that exits after it was stopped or replaced (a restart) is no
  /// longer current: its exit must not touch the status or the requests of
  /// the engine that replaced it.
  live: Mutex<u64>,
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
    live: Mutex::new(0),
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

/// What a Node.js candidate is worth: its version when the engine can run
/// on it, else why not ("missing", "not_node", "too_old").
fn judge_node(exists: bool, version: Option<&str>) -> Result<String, &'static str> {
  if !exists {
    return Err("missing");
  }
  let Some(version) = version else { return Err("not_node") };
  match parse_node_version(version) {
    Some((major, minor, _)) if (major, minor) >= MIN_NODE => Ok(version.to_string()),
    Some(_) => Err("too_old"),
    None => Err("not_node"),
  }
}

/// The Node.js to run the engine on, and what was wrong with the one named
/// in Settings when another had to be used. That is logged and shown in
/// Settings: the user chose that path and must not be left believing it is used.
async fn pick_node(app: &AppHandle) -> (Result<(PathBuf, String), String>, Option<NodePathProblem>) {
  let custom = settings::get().node_path.trim().to_string();
  let custom = (!custom.is_empty()).then(|| PathBuf::from(custom));
  let mut problem: Option<NodePathProblem> = None;
  let mut seen = Vec::new();
  for candidate in node_candidates(app) {
    if seen.contains(&candidate) {
      continue;
    }
    seen.push(candidate.clone());
    let exists = candidate.is_file();
    let version = if exists { node_version(&candidate).await } else { None };
    match judge_node(exists, version.as_deref()) {
      Ok(version) => {
        if let Some(p) = &problem {
          tracing::warn!(path = %p.path, reason = %p.reason, using = %candidate.display(), "the Node.js path in Settings is not usable; the engine uses another Node.js");
        }
        return (Ok((candidate, version)), problem);
      }
      Err(reason) => {
        if reason == "too_old" {
          tracing::warn!(node = %candidate.display(), version = version.as_deref().unwrap_or(""), "Node.js too old for the engine");
        }
        if custom.as_ref() == Some(&candidate) {
          problem = Some(NodePathProblem { path: candidate.display().to_string(), reason: reason.into(), version: version.clone() });
        }
      }
    }
  }
  if let Some(p) = &problem {
    tracing::warn!(path = %p.path, reason = %p.reason, "the Node.js path in Settings is not usable, and no other Node.js was found");
  }
  let error = format!("Node.js {}.{} or newer was not found. Install it, or set its path in Settings.", MIN_NODE.0, MIN_NODE.1);
  (Err(error), problem)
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

  /// The running engine's stdin and generation, starting it first if needed.
  async fn ensure_started(&self) -> Result<(Arc<AsyncMutex<ChildStdin>>, u64), String> {
    let mut running = self.running.lock().await;
    self.start_locked(&mut running).await
  }

  async fn start_locked(&self, running: &mut Option<Running>) -> Result<(Arc<AsyncMutex<ChildStdin>>, u64), String> {
    if let Some(r) = running.as_ref() {
      if r.generation == *self.live.lock() {
        return Ok((r.stdin.clone(), r.generation));
      }
      // It exited by itself (on_exit ran): start a new one.
      *running = None;
    }
    match self.spawn().await {
      Ok(r) => {
        let out = (r.stdin.clone(), r.generation);
        *running = Some(r);
        Ok(out)
      }
      Err(e) => {
        self.set_status(|s| {
          s.running = false;
          s.pid = None;
          s.error = Some(e.clone());
        });
        Err(e)
      }
    }
  }

  async fn spawn(&self) -> Result<Running, String> {
    let (picked, node_problem) = pick_node(&self.app).await;
    let (node, version) = match picked {
      Ok(found) => found,
      Err(e) => {
        self.set_status(|s| s.node_path_problem = node_problem);
        return Err(e);
      }
    };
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
    // Portable: the browsers get a home inside the data folder, so what they
    // keep under HOME and the XDG folders (Camoucat's ~/.camoucat, Chromium's
    // crash dumps and NSS store, Downloads) is not left on the host (Linux;
    // engine/src/config.ts). The engine itself keeps the real home: importing
    // from the browsers installed on this computer reads it.
    if p.portable {
      cmd.env("CAMOU_BROWSER_HOME", p.root.join("home"));
    }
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
          if let Some((_, tx)) = pending.lock().remove(&id) {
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

    // Up and current from here on, before its exit can be seen (an engine
    // that dies at once is then marked stopped, not left shown as running).
    let started_at = chrono::Local::now().to_rfc3339();
    self.set_status(|st| {
      st.running = true;
      st.error = None;
      st.pid = pid;
      st.node_path = Some(node.display().to_string());
      st.node_version = Some(version.clone());
      st.script = Some(script.display().to_string());
      st.started_at = Some(started_at);
      st.node_path_problem = node_problem;
    });
    *self.live.lock() = generation;
    // Watch for exit; a kill request ends it early.
    let (kill_tx, kill_rx) = oneshot::channel::<()>();
    let (exited_tx, exited_rx) = oneshot::channel::<()>();
    let engine = get();
    tokio::spawn(async move {
      let status = tokio::select! {
        status = child.wait() => status.ok(),
        _ = kill_rx => {
          let _ = child.start_kill();
          child.wait().await.ok()
        }
      };
      engine.on_exit(generation, status.and_then(|s| s.code()));
      let _ = exited_tx.send(());
    });

    tracing::info!(node = %node.display(), %version, pid, generation, "engine started");
    Ok(Running { stdin: Arc::new(AsyncMutex::new(stdin)), kill: Some(kill_tx), exited: Some(exited_rx), generation })
  }

  /// The process of `generation` is gone. Called once per process, also for
  /// one that was stopped on purpose.
  fn on_exit(&self, generation: u64, code: Option<i32>) {
    let current = {
      let mut live = self.live.lock();
      let current = *live == generation;
      if current {
        *live = 0;
      }
      current
    };
    // Its requests still waiting fail now rather than at their timeout; those
    // of a newer engine are not its to fail.
    for tx in take_pending(&mut self.pending.lock(), generation) {
      let _ = tx.send(Err(("engine_stopped".into(), "the engine stopped".into())));
    }
    // Browsers the engine ran went with it. (A restart waits for this before
    // it starts the next engine, so no run of the new one is caught here.)
    let event = json!({ "type": "engine-exit", "code": code });
    for f in self.listeners.lock().iter() {
      f(&event);
    }
    if !current {
      // Stopped on purpose: stop_locked() keeps the status.
      tracing::info!(?code, generation, "engine stopped");
      return;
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
      Some(r) if r.generation == *self.live.lock() => r.stdin.clone(),
      _ => return,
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
    let (stdin, generation) = self.ensure_started().await.map_err(|e| ("engine_stopped".to_string(), e))?;
    let id = self.next_id.fetch_add(1, Ordering::SeqCst);
    let (tx, rx) = oneshot::channel();
    self.pending.lock().insert(id, (generation, tx));
    let line = format!("{}\n", json!({ "id": id, "method": method, "params": params }));
    {
      let mut stdin = stdin.lock().await;
      if let Err(e) = stdin.write_all(line.as_bytes()).await.and(stdin.flush().await) {
        self.pending.lock().remove(&id);
        return Err(("engine_stopped".into(), format!("could not reach the engine: {e}")));
      }
    }
    // Not kept while waiting: a stop closes stdin to ask the engine to exit.
    drop(stdin);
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

  /// Stop the engine and wait until it is gone. The caller holds the
  /// `running` lock throughout, so no call starts another engine while this
  /// one is still exiting; calls made meanwhile wait and go to the next one.
  async fn stop_locked(&self, running: &mut Option<Running>) {
    let Some(mut r) = running.take() else { return };
    {
      let mut live = self.live.lock();
      if *live == r.generation {
        *live = 0;
      }
    }
    // Closing stdin asks it to exit; the kill is the fallback.
    drop(r.stdin);
    if let Some(mut exited) = r.exited.take() {
      if tokio::time::timeout(STOP_GRACE, &mut exited).await.is_err() {
        if let Some(kill) = r.kill.take() {
          let _ = kill.send(());
        }
        if tokio::time::timeout(Duration::from_secs(10), exited).await.is_err() {
          tracing::warn!(generation = r.generation, "the stopped engine did not exit");
        }
      }
    }
    self.set_status(|s| {
      s.running = false;
      s.pid = None;
    });
  }

  /// Stop the engine and start a new one (it reads the settings again).
  pub async fn restart(&self) -> Result<EngineStatus, String> {
    let mut running = self.running.lock().await;
    self.stop_locked(&mut running).await;
    self.start_locked(&mut running).await?;
    drop(running);
    Ok(self.status())
  }
}

/// Take out the requests that went to engine `generation`.
fn take_pending(pending: &mut Pending, generation: u64) -> Vec<oneshot::Sender<Reply>> {
  let ids: Vec<u64> = pending.iter().filter(|(_, (g, _))| *g == generation).map(|(id, _)| *id).collect();
  ids.into_iter().filter_map(|id| pending.remove(&id)).map(|(_, tx)| tx).collect()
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
    // May download the fingerprint model first.
    "fingerprint.gpus" => Some(Duration::from_secs(180)),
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
  use std::collections::HashMap;

  use tokio::sync::oneshot;

  use super::{allowed, judge_node, parse_node_version, take_pending, Pending};

  #[test]
  fn parses_node_versions() {
    assert_eq!(parse_node_version("v22.15.0\n"), Some((22, 15, 0)));
    assert_eq!(parse_node_version("v24.1"), Some((24, 1, 0)));
    assert_eq!(parse_node_version("garbage"), None);
  }

  #[test]
  fn judges_node_candidates() {
    assert_eq!(judge_node(true, Some("v22.15.0")), Ok("v22.15.0".to_string()));
    assert_eq!(judge_node(true, Some("v24.1.0")), Ok("v24.1.0".to_string()));
    assert_eq!(judge_node(false, None), Err("missing"));
    assert_eq!(judge_node(true, None), Err("not_node"));
    assert_eq!(judge_node(true, Some("Python 3.12.1")), Err("not_node"));
    assert_eq!(judge_node(true, Some("v22.14.0")), Err("too_old"));
    assert_eq!(judge_node(true, Some("v20.18.1")), Err("too_old"));
  }

  #[test]
  fn an_exit_fails_only_its_own_requests() {
    let mut pending: Pending = HashMap::new();
    let mut old = Vec::new();
    let mut new = Vec::new();
    for id in 0..4u64 {
      let (tx, rx) = oneshot::channel();
      // Requests 0 and 2 went to engine 1, 1 and 3 to its replacement, engine 2.
      let generation = 1 + id % 2;
      pending.insert(id, (generation, tx));
      if generation == 1 {
        old.push(rx);
      } else {
        new.push(rx);
      }
    }
    let taken = take_pending(&mut pending, 1);
    assert_eq!(taken.len(), 2);
    let mut keys: Vec<u64> = pending.keys().copied().collect();
    keys.sort();
    assert_eq!(keys, vec![1, 3], "engine 2's requests still wait for their replies");
    for tx in taken {
      let _ = tx.send(Err(("engine_stopped".into(), "the engine stopped".into())));
    }
    for mut rx in old {
      assert!(matches!(rx.try_recv(), Ok(Err(_))));
    }
    for mut rx in new {
      assert!(rx.try_recv().is_err(), "nothing was sent to engine 2's requests");
    }
  }

  #[test]
  fn only_known_methods_pass() {
    assert!(allowed("browsers.install").is_some());
    assert!(allowed("geoip.update").is_some());
    assert!(allowed("process.exit").is_none());
    assert!(allowed("browsers.").is_none());
  }
}

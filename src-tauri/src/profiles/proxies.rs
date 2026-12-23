//! The proxy library (53 to 57): proxies saved once and used by many
//! profiles, imported in bulk, checked (alive, exit IP, country, latency,
//! kind of address), and handed out to profiles. Kept in proxies.json next to
//! library.json; a profile refers to one by id and keeps a copy of it, so a
//! deleted proxy leaves its profiles with the same settings, never with none.
//! Besides plain proxies it keeps tunnels (59, 60): V2Ray-family and
//! Hysteria2 share links, run by Xray, and WireGuard or AmneziaWG configs; the
//! engine reads them (proxy.describe), so there is one parser.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Result};
use chrono::{DateTime, Utc};
use once_cell::sync::Lazy;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::Emitter;

use super::model::TUNNEL_KINDS;
use super::{app, coded, emit_changed, fresh_id, is_running, is_sealed, write_profile, BulkResult, ProxySettings, STORE};
use crate::{engine, paths};

pub const CHANGED_EVENT: &str = "proxies://changed";
pub const CHECK_EVENT: &str = "proxies://check";
const KINDS: &[&str] = &["http", "https", "socks4", "socks5"];
const SHARE_LINKS: &[&str] = &["vmess", "vless", "trojan", "ss", "hysteria2", "hy2"];

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ProxyEntry {
  pub id: String,
  pub name: String,
  /// http, https, socks4, socks5, or a tunnel: xray, wireguard, amneziawg.
  pub kind: String,
  /// For a tunnel, the server it reaches (shown and de-duplicated, not dialled).
  pub host: String,
  pub port: u16,
  pub username: String,
  pub password: String,
  /// A group name ("" for none): for sorting and rotation pools.
  pub group: String,
  pub tags: Vec<String>,
  pub notes: String,
  /// The provider's link that gives this proxy a new IP.
  pub rotate_url: String,
  /// A tunnel's share link or .conf text.
  pub config: String,
  /// The last check (see the engine's proxycheck.ts).
  pub check: Option<Value>,
  pub created_at: Option<DateTime<Utc>>,
  pub order: f64,
}

impl ProxyEntry {
  pub fn label(&self) -> String {
    format!("{}://{}:{}", self.kind, bracketed(&self.host), self.port)
  }

  pub fn is_tunnel(&self) -> bool {
    TUNNEL_KINDS.contains(&self.kind.as_str())
  }

  fn same_endpoint(&self, o: &ProxyEntry) -> bool {
    if self.is_tunnel() || o.is_tunnel() {
      return self.config.trim() == o.config.trim();
    }
    self.kind == o.kind && self.host.eq_ignore_ascii_case(&o.host) && self.port == o.port && self.username == o.username
  }

  /// What the engine connects through.
  pub fn upstream(&self) -> Value {
    upstream_of(&self.kind, &self.host, self.port, &self.username, &self.password, &self.config)
  }
}

/// An IPv6 host in [ ], as it goes before a ":port".
fn bracketed(host: &str) -> String {
  if host.contains(':') {
    format!("[{host}]")
  } else {
    host.to_string()
  }
}

fn upstream_of(kind: &str, host: &str, port: u16, username: &str, password: &str, config: &str) -> Value {
  if TUNNEL_KINDS.contains(&kind) {
    json!({ "kind": kind, "config": config })
  } else {
    json!({ "kind": kind, "host": host, "port": port, "username": username, "password": password })
  }
}

/// Reads a tunnel's link or config the way the engine will run it: its kind
/// (a WireGuard config with AmneziaWG keys is AmneziaWG), server and name.
async fn describe(e: &mut ProxyEntry) -> Result<()> {
  let d = engine::get().call("proxy.describe", json!({ "text": e.config }), Duration::from_secs(20)).await.map_err(|m| coded("bad_request", m))?;
  e.kind = d["kind"].as_str().unwrap_or("xray").to_string();
  e.host = d["host"].as_str().unwrap_or("").to_string();
  e.port = d["port"].as_u64().unwrap_or(0) as u16;
  if e.name.trim().is_empty() {
    e.name = d["name"].as_str().unwrap_or("").to_string();
  }
  Ok(())
}

/// The tools the hops need, installed now (a download the first time):
/// starting one inside a launch or check would eat its time limit.
pub async fn ensure_tools<'a>(hops: impl IntoIterator<Item = &'a Value>) -> Result<()> {
  let mut tools: Vec<&str> = Vec::new();
  for h in hops {
    let tool = match h["kind"].as_str() {
      Some("xray") | Some("wireguard") => "xray",
      Some("amneziawg") => "wireproxy",
      _ => continue,
    };
    if !tools.contains(&tool) {
      tools.push(tool);
    }
  }
  for tool in tools {
    engine::get()
      .call("tools.ensure", json!({ "tool": tool }), Duration::from_secs(600))
      .await
      .map_err(|m| coded("proxy", format!("could not install {tool}: {m}")))?;
  }
  Ok(())
}

static PROXIES: Lazy<RwLock<Vec<ProxyEntry>>> = Lazy::new(|| RwLock::new(Vec::new()));

fn file() -> PathBuf {
  paths::get().root.join("proxies.json")
}

/// Kept sealed in the file (see vault.rs); a backup opens them (archive.rs).
pub(crate) const SECRET_FIELDS: &[&str] = &["*.username", "*.password", "*.config", "*.rotateUrl"];

pub fn load() {
  let mut reseal = false;
  let list: Vec<ProxyEntry> = match std::fs::read(file()) {
    Ok(bytes) => match crate::vault::from_slice_sealed::<Vec<ProxyEntry>>(&bytes, SECRET_FIELDS) {
      Ok((list, found)) => {
        reseal = found.plain > 0 && crate::vault::ready();
        list
      }
      Err(e) => {
        let backup = file().with_extension(format!("broken-{}.json", Utc::now().format("%Y%m%d-%H%M%S")));
        let _ = std::fs::copy(file(), &backup);
        tracing::warn!("proxies.json unreadable ({e}); kept a copy at {}", backup.display());
        Vec::new()
      }
    },
    Err(_) => Vec::new(),
  };
  if reseal {
    // Passwords from before the vault: sealed now.
    if let Err(e) = save(&list) {
      tracing::warn!("could not seal the proxy library: {e:#}");
    }
  }
  *PROXIES.write() = list;
}

fn save(list: &[ProxyEntry]) -> Result<()> {
  // Passwords sealed, and the file readable by this user only.
  paths::write_atomic(&file(), &crate::vault::to_vec_sealed(&list, SECRET_FIELDS)?)?;
  Ok(())
}

fn emit() {
  if let Some(app) = app() {
    let _ = app.emit(CHANGED_EVENT, json!({}));
  }
  crate::sync::changed();
}

pub fn get(id: &str) -> Option<ProxyEntry> {
  PROXIES.read().iter().find(|p| p.id == id).cloned()
}

/// Every proxy with how many profiles use it.
pub fn list() -> Vec<Value> {
  let mut uses: HashMap<String, usize> = HashMap::new();
  for p in STORE.read().profiles.values() {
    if p.deleted_at.is_none() {
      if let Some(id) = &p.proxy.proxy_id {
        *uses.entry(id.clone()).or_default() += 1;
      }
    }
  }
  PROXIES
    .read()
    .iter()
    .map(|p| {
      let mut v = serde_json::to_value(p).unwrap_or(Value::Null);
      v["uses"] = json!(uses.get(&p.id).copied().unwrap_or(0));
      v
    })
    .collect()
}

/* ------------------------------------------------------------ edit */

fn clean(e: &mut ProxyEntry) -> Result<()> {
  e.kind = e.kind.trim().to_lowercase();
  if e.kind == "socks" {
    e.kind = "socks5".into();
  }
  if !KINDS.contains(&e.kind.as_str()) && !e.is_tunnel() {
    bail!("[bad_request] unknown proxy type {}", e.kind);
  }
  e.host = e.host.trim().trim_start_matches('[').trim_end_matches(']').chars().take(255).collect();
  e.config = e.config.trim().chars().take(64 * 1024).collect();
  if e.is_tunnel() {
    if e.config.is_empty() {
      bail!("[bad_request] paste the link or the WireGuard config");
    }
    e.username.clear();
    e.password.clear();
  } else {
    e.config.clear();
    if e.host.is_empty() || e.host.contains(char::is_whitespace) || e.port == 0 {
      bail!("[bad_request] the proxy needs a host and a port");
    }
  }
  e.name = e.name.trim().chars().take(200).collect();
  e.username = e.username.chars().take(255).collect();
  e.password = e.password.chars().take(255).collect();
  e.group = e.group.trim().chars().take(100).collect();
  e.notes = e.notes.chars().take(5000).collect();
  e.rotate_url = e.rotate_url.trim().chars().take(2000).collect();
  if !e.rotate_url.is_empty() && !(e.rotate_url.starts_with("https://") || e.rotate_url.starts_with("http://")) {
    bail!("[bad_request] the change-IP link must start with http:// or https://");
  }
  e.tags = e.tags.iter().map(|t| t.trim().chars().take(50).collect::<String>()).filter(|t| !t.is_empty()).take(20).collect();
  Ok(())
}

/// Add or change one. A change refreshes the copy the profiles using it keep.
pub async fn save_entry(mut input: ProxyEntry) -> Result<ProxyEntry> {
  clean(&mut input)?;
  if input.is_tunnel() {
    describe(&mut input).await?;
  }
  let mut list = PROXIES.write();
  let out = if let Some(e) = list.iter_mut().find(|e| !input.id.is_empty() && e.id == input.id) {
    let keep_check = e.same_endpoint(&input) && e.password == input.password && e.kind == input.kind;
    let check = if keep_check { e.check.take() } else { None };
    *e = ProxyEntry { id: e.id.clone(), created_at: e.created_at, order: e.order, check, ..input };
    e.clone()
  } else {
    let order = list.iter().map(|e| e.order).fold(0.0, f64::max) + 1.0;
    let e = ProxyEntry { id: fresh_id(), created_at: Some(Utc::now()), order, check: None, ..input };
    list.push(e.clone());
    e
  };
  save(&list)?;
  drop(list);
  refresh_copies(&out);
  emit();
  Ok(out)
}

/// The profiles using `e` keep its current settings (shown in their details,
/// used if it is deleted).
fn refresh_copies(e: &ProxyEntry) {
  let mut touched = Vec::new();
  {
    let mut store = STORE.write();
    for p in store.profiles.values_mut() {
      if p.proxy.proxy_id.as_deref() == Some(e.id.as_str()) && !is_sealed(p) {
        copy_into(&mut p.proxy, e);
        if write_profile(p).is_ok() {
          touched.push(p.id.clone());
        }
      }
    }
  }
  if !touched.is_empty() {
    emit_changed(&touched, &[]);
  }
}

fn copy_into(ps: &mut ProxySettings, e: &ProxyEntry) {
  ps.kind = e.kind.clone();
  ps.host = e.host.clone();
  ps.port = e.port;
  ps.username = e.username.clone();
  ps.password = e.password.clone();
  ps.config = e.config.clone();
}

/// Delete. Profiles using one keep its settings as their own.
pub fn delete(ids: &[String]) -> Result<usize> {
  let removed: Vec<ProxyEntry> = {
    let mut list = PROXIES.write();
    let (gone, keep): (Vec<_>, Vec<_>) = list.drain(..).partition(|e| ids.contains(&e.id));
    *list = keep;
    save(&list)?;
    gone
  };
  let mut touched = Vec::new();
  {
    let mut store = STORE.write();
    for p in store.profiles.values_mut() {
      let Some(e) = p.proxy.proxy_id.as_deref().and_then(|id| removed.iter().find(|e| e.id == id)) else { continue };
      if is_sealed(p) {
        // Its settings are encrypted: the launch reports the missing proxy.
        continue;
      }
      let e = e.clone();
      copy_into(&mut p.proxy, &e);
      p.proxy.proxy_id = None;
      if p.proxy.rotate_link {
        p.proxy.rotate_link = false;
      }
      if write_profile(p).is_ok() {
        touched.push(p.id.clone());
      }
    }
  }
  if !touched.is_empty() {
    emit_changed(&touched, &[]);
  }
  emit();
  Ok(removed.len())
}

/// Moves proxies into a group ("" for none).
pub fn set_group(ids: &[String], group: &str) -> Result<()> {
  let mut list = PROXIES.write();
  for e in list.iter_mut().filter(|e| ids.contains(&e.id)) {
    e.group = group.trim().chars().take(100).collect();
  }
  save(&list)?;
  drop(list);
  emit();
  Ok(())
}

/* ------------------------------------------------------------ import and export */

/// One line as people paste proxies: a URL, user:pass@host:port,
/// host:port@user:pass, host:port:user:pass, user:pass:host:port, host:port,
/// or space-separated "kind host port user pass". A name may follow " # ".
pub fn parse_line(line: &str, default_kind: &str) -> Option<ProxyEntry> {
  let (body, name) = match line.split_once(" # ") {
    Some((b, n)) => (b.trim(), n.trim()),
    None => (line.trim(), ""),
  };
  if body.is_empty() || body.starts_with('#') {
    return None;
  }
  let mut e = ProxyEntry { name: name.into(), kind: default_kind.into(), ..Default::default() };
  if let Some((scheme, _)) = body.split_once("://") {
    if SHARE_LINKS.contains(&scheme.to_lowercase().as_str()) {
      // Read by the engine (describe) before it is kept.
      e.kind = "xray".into();
      e.config = body.into();
      return Some(e);
    }
  }
  let is_port = |s: &str| s.parse::<u16>().ok().filter(|p| *p > 0);
  let mut rest = body.to_string();
  if let Some((scheme, after)) = body.split_once("://") {
    e.kind = scheme.to_lowercase().replace("socks5h", "socks5").replace("socks4a", "socks4");
    rest = after.trim_end_matches('/').to_string();
  } else if body.contains(char::is_whitespace) {
    let f: Vec<&str> = body.split_whitespace().collect();
    let (kind, f) = if KINDS.contains(&f[0].to_lowercase().as_str()) || f[0].eq_ignore_ascii_case("socks") { (Some(f[0].to_lowercase()), &f[1..]) } else { (None, &f[..]) };
    if f.len() >= 2 {
      e.kind = kind.unwrap_or(e.kind);
      e.host = f[0].into();
      e.port = is_port(f[1])?;
      e.username = f.get(2).copied().unwrap_or("").into();
      e.password = f.get(3).copied().unwrap_or("").into();
      return clean(&mut e).ok().map(|_| e);
    }
    return None;
  }
  let decode = |s: &str| percent_decode(s);
  if let Some((auth, hostport)) = rest.rsplit_once('@') {
    // user:pass@host:port, or host:port@user:pass
    let (a, b) = if hostport.rsplit_once(':').is_some_and(|(_, p)| is_port(p).is_some()) { (auth, hostport) } else { (hostport, auth) };
    let (h, p) = b.rsplit_once(':')?;
    e.host = h.into();
    e.port = is_port(p)?;
    let (u, pw) = a.split_once(':').unwrap_or((a, ""));
    e.username = decode(u);
    e.password = decode(pw);
  } else if let Some((h, after)) = rest.strip_prefix('[').and_then(|r| r.split_once("]:")) {
    // [IPv6]:port, then maybe :user:pass: the address has colons of its own.
    let (p, auth) = after.split_once(':').unwrap_or((after, ""));
    e.host = h.into();
    e.port = is_port(p)?;
    let (u, pw) = auth.split_once(':').unwrap_or((auth, ""));
    e.username = u.into();
    e.password = pw.into();
  } else {
    let f: Vec<&str> = rest.split(':').collect();
    match f.len() {
      2 => {
        e.host = f[0].into();
        e.port = is_port(f[1])?;
      }
      n if n >= 4 && is_port(f[1]).is_some() => {
        e.host = f[0].into();
        e.port = is_port(f[1])?;
        e.username = f[2].into();
        e.password = f[3..].join(":");
      }
      4 if is_port(f[3]).is_some() => {
        e.username = f[0].into();
        e.password = f[1].into();
        e.host = f[2].into();
        e.port = is_port(f[3])?;
      }
      _ => return None,
    }
  }
  clean(&mut e).ok().map(|_| e)
}

fn percent_decode(s: &str) -> String {
  let b = s.as_bytes();
  let mut out = Vec::with_capacity(b.len());
  let mut i = 0;
  while i < b.len() {
    if b[i] == b'%' && i + 2 < b.len() {
      if let Some(v) = std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
        out.push(v);
        i += 3;
        continue;
      }
    }
    out.push(b[i]);
    i += 1;
  }
  String::from_utf8_lossy(&out).into_owned()
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ImportInput {
  pub text: String,
  /// Type for lines without one.
  pub kind: String,
  pub group: String,
  pub rotate_url: String,
  /// The name for a WireGuard config (its file's name).
  pub name: String,
}

pub async fn import(input: ImportInput) -> Result<Value> {
  let kind = if KINDS.contains(&input.kind.as_str()) { input.kind.clone() } else { "http".to_string() };
  // The change-IP link every imported proxy gets, held to the rule the edit form keeps (clean).
  let rotate_url: String = input.rotate_url.trim().chars().take(2000).collect();
  if !rotate_url.is_empty() && !(rotate_url.starts_with("https://") || rotate_url.starts_with("http://")) {
    bail!("[bad_request] the change-IP link must start with http:// or https://");
  }
  let mut bad = Vec::new();
  // With the line each came from, for the report.
  let mut found: Vec<(usize, ProxyEntry)> = Vec::new();
  let text = input.text.trim_start_matches('\u{feff}');
  if text.lines().any(|l| l.trim().eq_ignore_ascii_case("[interface]")) {
    // A WireGuard or AmneziaWG config is one tunnel, the whole text.
    found.push((1, ProxyEntry { kind: "wireguard".into(), config: text.trim().into(), name: input.name.trim().into(), ..Default::default() }));
  } else {
    for (i, line) in text.lines().enumerate().take(100_000) {
      if line.trim().is_empty() || line.trim_start().starts_with('#') {
        continue;
      }
      match parse_line(line, &kind) {
        Some(e) => found.push((i + 1, e)),
        None => bad.push(json!({ "line": i + 1, "text": line.chars().take(80).collect::<String>() })),
      }
    }
  }
  let mut ready = Vec::with_capacity(found.len());
  for (line, mut e) in found {
    if e.is_tunnel() {
      if let Err(err) = describe(&mut e).await {
        // The message without its "[code] " prefix, which is for the UI's error mapping.
        let msg = err.to_string();
        let msg = msg.strip_prefix('[').and_then(|m| m.split_once("] ")).map_or(msg.as_str(), |(_, m)| m).to_string();
        bad.push(json!({ "line": line, "text": e.config.lines().next().unwrap_or("").chars().take(80).collect::<String>(), "error": msg }));
        continue;
      }
    }
    ready.push(e);
  }
  let mut added = 0usize;
  let mut duplicates = 0usize;
  let mut list = PROXIES.write();
  let mut order = list.iter().map(|e| e.order).fold(0.0, f64::max);
  for mut e in ready {
    if list.iter().any(|x| x.same_endpoint(&e)) {
      duplicates += 1;
      continue;
    }
    order += 1.0;
    e.id = fresh_id();
    e.group = input.group.trim().chars().take(100).collect();
    e.rotate_url = rotate_url.clone();
    e.created_at = Some(Utc::now());
    e.order = order;
    list.push(e);
    added += 1;
  }
  save(&list)?;
  drop(list);
  emit();
  Ok(json!({ "added": added, "duplicates": duplicates, "bad": bad }))
}

/// Text to save or copy: one proxy a line, as a URL or host:port:user:pass.
pub fn export(ids: &[String], format: &str) -> String {
  let enc = |x: &str| x.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-._~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect::<String>();
  PROXIES
    .read()
    .iter()
    .filter(|e| ids.is_empty() || ids.contains(&e.id))
    // A WireGuard config is a file of its own, not a line (exported one by one).
    .filter(|e| e.kind != "wireguard" && e.kind != "amneziawg")
    .map(|e| match format {
      _ if e.kind == "xray" => e.config.clone(),
      "colon" if e.username.is_empty() => format!("{}:{}", bracketed(&e.host), e.port),
      "colon" => format!("{}:{}:{}:{}", bracketed(&e.host), e.port, e.username, e.password),
      _ if e.username.is_empty() => e.label(),
      _ => format!("{}://{}:{}@{}:{}", e.kind, enc(&e.username), enc(&e.password), bracketed(&e.host), e.port),
    })
    .collect::<Vec<_>>()
    .join("\n")
}

/// Reads a list from a text file the user picked (at most 20 MB).
pub fn read_list_file(path: &str) -> Result<String> {
  let meta = std::fs::metadata(path)?;
  if !meta.is_file() || meta.len() > 20 * 1024 * 1024 {
    bail!("[bad_request] pick a text file under 20 MB");
  }
  let bytes = std::fs::read(path)?;
  let text = String::from_utf8_lossy(&bytes).trim_start_matches('\u{feff}').to_string();
  Ok(text)
}

const PEM_BEGIN: &str = "-----BEGIN CERTIFICATE-----";
const PEM_END: &str = "-----END CERTIFICATE-----";

/// The certificates in a file the user picked (61b), as PEM: every PEM block
/// in it, or the file itself when it is one DER certificate.
pub fn read_certificate(path: &str) -> Result<Vec<String>> {
  let meta = std::fs::metadata(path)?;
  if !meta.is_file() || meta.len() > 1024 * 1024 {
    bail!("[bad_request] pick a certificate file under 1 MB");
  }
  let bytes = std::fs::read(path)?;
  let text = String::from_utf8_lossy(&bytes);
  let mut out = Vec::new();
  let mut rest = text.as_ref();
  while let Some(i) = rest.find(PEM_BEGIN) {
    let Some(j) = rest[i..].find(PEM_END) else { break };
    out.push(rest[i..i + j + PEM_END.len()].to_string());
    rest = &rest[i + j + PEM_END.len()..];
  }
  if out.is_empty() {
    // DER is an ASN.1 SEQUENCE; anything else is not a certificate.
    if bytes.len() < 64 || bytes[0] != 0x30 {
      bail!("[bad_request] the file is not a PEM or DER certificate");
    }
    let b64 = data_encoding::BASE64.encode(&bytes);
    let body: Vec<&str> = b64.as_bytes().chunks(64).map(|c| std::str::from_utf8(c).unwrap_or("")).collect();
    out.push(format!("{PEM_BEGIN}\n{}\n{PEM_END}", body.join("\n")));
  }
  Ok(out)
}

/// Writes the list to a file the user picked; it holds passwords, so 0600.
pub fn export_file(ids: &[String], format: &str, path: &str) -> Result<usize> {
  let text = export(ids, format);
  let n = text.lines().count();
  paths::write_atomic(std::path::Path::new(path), format!("{text}\n").as_bytes())?;
  Ok(n)
}

/* ------------------------------------------------------------ checks */

/// What the engine's proxy.check gets for one proxy: with the UDP check,
/// through the STUN server Settings name (the engine's default when none).
fn check_params(hop: Value, lookup: bool) -> Value {
  json!({ "proxy": hop, "lookup": lookup, "udp": true, "stun": crate::settings::get().proxy_check_stun })
}

/// Checks proxies, several at once; each result is sent as it comes and saved.
pub async fn check(ids: Vec<String>, lookup: bool) -> Result<Value> {
  let entries: Vec<ProxyEntry> = PROXIES.read().iter().filter(|e| ids.contains(&e.id)).cloned().collect();
  let total = entries.len();
  ensure_tools(entries.iter().map(|e| e.upstream()).collect::<Vec<_>>().iter()).await?;
  let sem = Arc::new(tokio::sync::Semaphore::new(8));
  let mut set = tokio::task::JoinSet::new();
  for e in entries {
    let sem = sem.clone();
    set.spawn(async move {
      let _permit = sem.acquire_owned().await;
      let params = check_params(e.upstream(), lookup);
      let result = engine::get()
        .call("proxy.check", params, Duration::from_secs(60))
        .await
        .unwrap_or_else(|err| json!({ "ok": false, "error": err, "checkedAt": Utc::now().to_rfc3339() }));
      (e.id, result)
    });
  }
  let mut done = 0usize;
  let mut alive = 0usize;
  while let Some(r) = set.join_next().await {
    let Ok((id, result)) = r else { continue };
    done += 1;
    if result["ok"] == json!(true) {
      alive += 1;
    }
    {
      let mut list = PROXIES.write();
      if let Some(e) = list.iter_mut().find(|e| e.id == id) {
        e.check = Some(result.clone());
      }
    }
    if let Some(app) = app() {
      let _ = app.emit(CHECK_EVENT, json!({ "id": id, "result": result, "done": done, "total": total }));
    }
  }
  save(&PROXIES.read())?;
  emit();
  Ok(json!({ "total": total, "alive": alive }))
}

/// Checks a proxy that is not saved (the profile form's own fields).
pub async fn check_one(ps: &ProxySettings, lookup: bool) -> Result<Value> {
  let mut e = ProxyEntry { kind: ps.kind.clone(), host: ps.host.clone(), port: ps.port, username: ps.username.clone(), password: ps.password.clone(), config: ps.config.clone(), ..Default::default() };
  clean(&mut e)?;
  let hop = e.upstream();
  ensure_tools([&hop]).await?;
  engine::get().call("proxy.check", check_params(hop, lookup), Duration::from_secs(60)).await.map_err(|e| anyhow::anyhow!(e))
}

/// What the app shows for a link or config before it is saved.
pub async fn describe_text(text: &str) -> Result<Value> {
  engine::get().call("proxy.describe", json!({ "text": text }), Duration::from_secs(20)).await.map_err(|m| coded("bad_request", m))
}

/* ------------------------------------------------------------ handing out */

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AssignInput {
  pub profile_ids: Vec<String>,
  pub proxy_ids: Vec<String>,
  /// "order": in turn; "random"; "unused": least used first, so profiles
  /// do not share an exit while there are free ones.
  pub mode: String,
}

pub fn assign(input: AssignInput) -> Result<BulkResult> {
  let pool: Vec<ProxyEntry> = {
    let list = PROXIES.read();
    input.proxy_ids.iter().filter_map(|id| list.iter().find(|e| &e.id == id).cloned()).collect()
  };
  if pool.is_empty() {
    return Err(coded("bad_request", "pick at least one proxy"));
  }
  let mut uses: BTreeMap<String, usize> = pool.iter().map(|e| (e.id.clone(), 0)).collect();
  for p in STORE.read().profiles.values() {
    if let Some(id) = &p.proxy.proxy_id {
      if !input.profile_ids.contains(&p.id) && p.deleted_at.is_none() {
        if let Some(n) = uses.get_mut(id) {
          *n += 1;
        }
      }
    }
  }
  let mut updated = Vec::new();
  let mut skipped = Vec::new();
  let mut i = 0usize;
  {
    let mut store = STORE.write();
    for pid in &input.profile_ids {
      let Some(p) = store.profiles.get_mut(pid) else { continue };
      if is_sealed(p) || is_running(pid) {
        skipped.push(pid.clone());
        continue;
      }
      let e = match input.mode.as_str() {
        "random" => &pool[(uuid::Uuid::new_v4().as_u128() % pool.len() as u128) as usize],
        "unused" => pool.iter().min_by_key(|e| (uses[&e.id], e.order as i64)).expect("pool is not empty"),
        _ => &pool[i % pool.len()],
      };
      i += 1;
      *uses.get_mut(&e.id).expect("in the pool") += 1;
      copy_into(&mut p.proxy, e);
      p.proxy.proxy_id = Some(e.id.clone());
      p.updated_at = Utc::now();
      write_profile(p)?;
      updated.push(pid.clone());
    }
  }
  emit_changed(&updated, &[]);
  emit();
  Ok(BulkResult { updated, skipped })
}

/* ------------------------------------------------------------ at launch */

/// What a profile's proxy settings come to: the upstream, rotation and bypass
/// for the engine. A library proxy that is gone is an error, never "no proxy".
pub fn resolve(ps: &ProxySettings) -> Result<Option<(Value, Option<Value>)>> {
  let entry = match &ps.proxy_id {
    Some(id) => Some(get(id).ok_or_else(|| coded("proxy_missing", "the saved proxy this profile uses was deleted; pick another"))?),
    None => None,
  };
  let upstream = match &entry {
    Some(e) => e.upstream(),
    None if ps.is_set() => {
      if !KINDS.contains(&ps.kind.as_str()) && !ps.is_tunnel() {
        return Err(coded("proxy", format!("unknown proxy type {}", ps.kind)));
      }
      upstream_of(&ps.kind, &ps.host, ps.port, &ps.username, &ps.password, &ps.config)
    }
    None => return Ok(None),
  };
  let rotation = if ps.rotates() {
    let pool: Vec<Value> = match ps.rotate_group.as_deref().filter(|g| !g.is_empty()) {
      Some(g) => {
        let list = PROXIES.read();
        // Start from the profile's own proxy, then the others of the group.
        let mut members: Vec<&ProxyEntry> = list.iter().filter(|e| e.group == g).collect();
        if let Some(cur) = &entry {
          if let Some(i) = members.iter().position(|e| e.id == cur.id) {
            members.rotate_left(i);
          }
        }
        members.iter().map(|e| e.upstream()).collect()
      }
      None => Vec::new(),
    };
    let url = entry.as_ref().filter(|_| ps.rotate_link).map(|e| e.rotate_url.clone()).filter(|u| !u.is_empty());
    (!pool.is_empty() || url.is_some()).then(|| json!({ "everyMin": ps.rotate_every_min, "pool": pool, "url": url }))
  } else {
    None
  };
  Ok(Some((upstream, rotation)))
}

/* ------------------------------------------------------------ sync */

/// Every proxy as stored, for sync.
pub fn sync_list() -> Vec<Value> {
  PROXIES.read().iter().filter_map(|p| serde_json::to_value(p).ok()).collect()
}

/// Proxies added, changed or removed on another device.
pub fn sync_apply(upserts: Vec<Value>, removes: &[String]) -> Result<()> {
  {
    let mut list = PROXIES.write();
    crate::sync::local::merge_list(&mut list, |p: &ProxyEntry| p.id.clone(), upserts, removes);
    save(&list)?;
  }
  emit();
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn reads_the_usual_formats() {
    let p = |s: &str| parse_line(s, "http").map(|e| (e.kind, e.host, e.port, e.username, e.password));
    let full = |k: &str| Some((k.to_string(), "1.2.3.4".to_string(), 8080, "user".to_string(), "pa:ss".to_string()));
    assert_eq!(p("socks5://user:pa%3Ass@1.2.3.4:8080"), full("socks5"));
    assert_eq!(p("user:pa:ss@1.2.3.4:8080").map(|x| x.4), Some("pa:ss".into()));
    assert_eq!(p("1.2.3.4:8080:user:pa:ss"), full("http"));
    assert_eq!(p("1.2.3.4:8080@user:pa:ss"), full("http"));
    assert_eq!(p("socks5 1.2.3.4 8080 user pa:ss"), full("socks5"));
    assert_eq!(p("user:pass:1.2.3.4:8080").map(|x| (x.1, x.3)), Some(("1.2.3.4".into(), "user".into())));
    assert_eq!(p("proxy.example:3128").map(|x| (x.1, x.2)), Some(("proxy.example".into(), 3128)));
    assert_eq!(parse_line("1.2.3.4:8080 # Shop A", "socks5").map(|e| (e.kind, e.name)), Some(("socks5".into(), "Shop A".into())));
    assert!(p("1.2.3.4:99999").is_none());
    assert!(p("ftp://1.2.3.4:21").is_none());
    assert!(p("just text").is_none());
    // Share links are kept whole for the engine to read.
    let l = parse_line("vless://id@h.example:443?type=ws#Tokyo", "http").unwrap();
    assert_eq!((l.kind.as_str(), l.config.as_str()), ("xray", "vless://id@h.example:443?type=ws#Tokyo"));
    assert_eq!(parse_line("SS://abc@h:1", "http").map(|e| e.kind), Some("xray".into()));
    // Hysteria2, in both spellings, with a port list a plain proxy line would misread.
    for link in ["hysteria2://pw@hy.example:443,20000-30000/?obfs=salamander&obfs-password=x#HK", "HY2://pw@hy.example:443#HK"] {
      let l = parse_line(link, "http").unwrap();
      assert_eq!((l.kind.as_str(), l.config.as_str(), l.host.as_str()), ("xray", link, ""), "{link}");
    }
  }

  #[test]
  fn tunnels_export_as_their_link() {
    let e = ProxyEntry { id: "a".into(), kind: "xray".into(), host: "hy.example".into(), port: 443, config: "hy2://pw@hy.example:443#HK".into(), ..Default::default() };
    PROXIES.write().push(e);
    assert_eq!(export(&["a".into()], "url"), "hy2://pw@hy.example:443#HK");
    assert_eq!(export(&["a".into()], "colon"), "hy2://pw@hy.example:443#HK");
    PROXIES.write().retain(|e| e.id != "a");
  }

  #[test]
  fn reads_and_writes_ipv6_hosts() {
    let p = |s: &str| parse_line(s, "http").map(|e| (e.kind, e.host, e.port, e.username, e.password));
    let v6 = |k: &str, h: &str, port: u16, u: &str, pw: &str| Some((k.to_string(), h.to_string(), port, u.to_string(), pw.to_string()));
    assert_eq!(p("http://[2001:db8::1]:8012"), v6("http", "2001:db8::1", 8012, "", ""));
    assert_eq!(p("user:pw@[2001:db8::2]:8013"), v6("http", "2001:db8::2", 8013, "user", "pw"));
    assert_eq!(p("[2001:db8::3]:8014"), v6("http", "2001:db8::3", 8014, "", ""));
    assert_eq!(p("[2001:db8::4]:8015:user:pa:ss"), v6("http", "2001:db8::4", 8015, "user", "pa:ss"));
    assert_eq!(p("socks5://[::1]:1080/"), v6("socks5", "::1", 1080, "", ""));
    assert!(p("[2001:db8::5]").is_none(), "no port");
    assert!(p("[2001:db8::5]:99999").is_none());
    // What export writes, import reads back.
    let e = ProxyEntry { kind: "socks5".into(), host: "2001:db8::1".into(), port: 1080, ..Default::default() };
    assert_eq!(e.label(), "socks5://[2001:db8::1]:1080");
    assert_eq!(p(&e.label()), v6("socks5", "2001:db8::1", 1080, "", ""));
    assert_eq!(ProxyEntry { host: "1.2.3.4".into(), ..e.clone() }.label(), "socks5://1.2.3.4:1080");
  }
}

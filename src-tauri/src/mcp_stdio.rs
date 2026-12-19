//! `camou-manager --mcp`: the MCP server over stdio, for AI clients that
//! start their servers as programs (Claude Desktop, Claude Code, Cursor).
//!
//! It is a bridge: each line from stdin is posted to the running app's
//! /mcp and the answer is written to stdout. The app must be open with its
//! API on; where it listens comes from CAMOU_API_URL and CAMOU_API_TOKEN, or
//! from the api.json the app writes (read again for every message, so the
//! bridge follows a restart or a new token).

use std::io::{BufRead, Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

const APP_ID: &str = "dev.camoumanager.desktop";

fn data_dirs() -> Vec<PathBuf> {
  let mut out = Vec::new();
  if let Some(d) = std::env::var_os("CAMOU_MANAGER_DATA") {
    out.push(PathBuf::from(d));
  }
  if let Some(d) = crate::paths::portable_root() {
    out.push(d);
  }
  let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from).unwrap_or_default();
  if cfg!(windows) {
    out.push(std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(|| home.join("AppData").join("Roaming")).join(APP_ID));
  } else if cfg!(target_os = "macos") {
    out.push(home.join("Library").join("Application Support").join(APP_ID));
  } else {
    out.push(std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".local").join("share")).join(APP_ID));
  }
  out
}

/// (host:port, token) of the running app's API.
fn discover() -> Result<(String, String), String> {
  if let (Ok(url), Ok(token)) = (std::env::var("CAMOU_API_URL"), std::env::var("CAMOU_API_TOKEN")) {
    return Ok((host_port(&url)?, token));
  }
  for d in data_dirs() {
    if let Ok(bytes) = std::fs::read(d.join("api.json")) {
      let v: Value = serde_json::from_slice(&bytes).map_err(|e| format!("api.json is unreadable: {e}"))?;
      let url = v["url"].as_str().unwrap_or_default();
      let token = v["token"].as_str().unwrap_or_default();
      return Ok((host_port(url)?, token.to_string()));
    }
  }
  Err("Camou Manager is not running, or its API is off: open the app and turn on Automation > API".into())
}

/// The API only listens on 127.0.0.1: "http://127.0.0.1:50325" → "127.0.0.1:50325".
fn host_port(url: &str) -> Result<String, String> {
  let rest = url.trim().trim_end_matches('/').strip_prefix("http://").ok_or_else(|| format!("the API address must be http://127.0.0.1:port, not {url}"))?;
  if !(rest.starts_with("127.0.0.1:") || rest.starts_with("localhost:")) {
    return Err(format!("the API address must be on this computer, not {url}"));
  }
  Ok(rest.to_string())
}

/// POST /mcp; the answer's body (empty for 202).
fn post(addr: &str, token: &str, body: &str) -> Result<(u16, String), String> {
  let mut s = TcpStream::connect(addr).map_err(|e| format!("could not reach Camou Manager at {addr} ({e}): is the app open with its API on?"))?;
  let _ = s.set_write_timeout(Some(Duration::from_secs(30)));
  let req = format!(
    "POST /mcp HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
    body.len()
  );
  s.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
  let mut raw = Vec::new();
  s.read_to_end(&mut raw).map_err(|e| e.to_string())?;
  parse_response(&raw)
}

fn parse_response(raw: &[u8]) -> Result<(u16, String), String> {
  let split = raw.windows(4).position(|w| w == b"\r\n\r\n").ok_or("a broken answer from the app")?;
  let head = String::from_utf8_lossy(&raw[..split]).to_string();
  let mut body = raw[split + 4..].to_vec();
  let status: u16 = head.split_whitespace().nth(1).and_then(|c| c.parse().ok()).ok_or("a broken status line")?;
  if head.lines().any(|l| l.to_ascii_lowercase().starts_with("transfer-encoding:") && l.to_ascii_lowercase().contains("chunked")) {
    body = unchunk(&body);
  }
  Ok((status, String::from_utf8_lossy(&body).trim().to_string()))
}

fn unchunk(mut b: &[u8]) -> Vec<u8> {
  let mut out = Vec::new();
  while let Some(eol) = b.windows(2).position(|w| w == b"\r\n") {
    let size = usize::from_str_radix(String::from_utf8_lossy(&b[..eol]).split(';').next().unwrap_or("0").trim(), 16).unwrap_or(0);
    if size == 0 {
      break;
    }
    let start = eol + 2;
    let end = (start + size).min(b.len());
    out.extend_from_slice(&b[start..end]);
    b = &b[(end + 2).min(b.len())..];
  }
  out
}

fn reply_error(id: &Value, message: &str) -> String {
  json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": message } }).to_string()
}

/// One message from the client: its answer line, if it gets one.
fn forward(line: &str) -> Option<String> {
  let msg: Value = match serde_json::from_str(line) {
    Ok(v) => v,
    Err(e) => return Some(json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": format!("parse error: {e}") } }).to_string()),
  };
  let id = msg.get("id").cloned();
  let answer = discover().and_then(|(addr, token)| post(&addr, &token, line));
  match (answer, id) {
    (Ok((_, body)), _) if !body.is_empty() && body.starts_with(['{', '[']) => Some(body),
    (Ok((200..=299, _)), _) => None,
    (Ok((status, body)), Some(id)) => Some(reply_error(&id, &format!("Camou Manager answered {status}: {}", body.chars().take(300).collect::<String>()))),
    (Err(e), Some(id)) => Some(reply_error(&id, &e)),
    (_, None) => None,
  }
}

/// Reads stdin until it closes. Messages run side by side (a long tool call
/// does not hold up a ping); answers are written whole, one per line.
pub fn run() {
  let out = Arc::new(Mutex::new(std::io::stdout()));
  let stdin = std::io::stdin();
  let mut workers = Vec::new();
  for line in stdin.lock().lines() {
    let Ok(line) = line else { break };
    if line.trim().is_empty() {
      continue;
    }
    let out = out.clone();
    workers.push(std::thread::spawn(move || {
      if let Some(answer) = forward(line.trim()) {
        let mut o = out.lock().unwrap_or_else(|e| e.into_inner());
        let _ = writeln!(o, "{}", answer.replace('\n', " "));
        let _ = o.flush();
      }
    }));
    workers.retain(|w| !w.is_finished());
  }
  for w in workers {
    let _ = w.join();
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn answers_are_read() {
    let raw = b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 7\r\n\r\n{\"a\":1}";
    assert_eq!(parse_response(raw).unwrap(), (200, "{\"a\":1}".to_string()));
    let raw = b"HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n4\r\n{\"a\"\r\n3\r\n:1}\r\n0\r\n\r\n";
    assert_eq!(parse_response(raw).unwrap().1, "{\"a\":1}");
    assert_eq!(parse_response(b"HTTP/1.1 202 Accepted\r\ncontent-length: 0\r\n\r\n").unwrap(), (202, String::new()));
  }

  #[test]
  fn only_this_computer() {
    assert_eq!(host_port("http://127.0.0.1:50325/").unwrap(), "127.0.0.1:50325");
    assert!(host_port("http://example.com:80").is_err());
    assert!(host_port("https://127.0.0.1:1").is_err());
  }
}

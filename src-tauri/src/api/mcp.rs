//! The MCP server (80): Model Context Protocol over "Streamable HTTP" at
//! POST /mcp on the local API, so Claude, Cursor and other AI agents can list
//! and drive the profiles. It answers each JSON-RPC message with plain JSON
//! (the spec lets a server skip the event stream) and opens no stream of its
//! own (GET is 405). The API's guard runs first: the token, no web pages,
//! only 127.0.0.1.
//!
//! Clients that only speak stdio reach it through the app binary's `--mcp`
//! mode (mcp_stdio.rs).

use axum::body::Bytes;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};

use crate::automation::tools::{self, Scope};
use crate::settings;

/// Newest first: a client asking for one of these gets it, others the newest.
pub const PROTOCOL_VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS: &str = "Camou Manager keeps anti-detect browser profiles: each has its own fingerprint, proxy and cookies. \
Find profiles with list_profiles, open one with start_profile, then work its pages with the browser_ tools: \
browser_snapshot reads the page with a ref for each element, and click, type and the rest take that ref. \
Take a new snapshot after the page changes. Saved recipes replay recorded steps (list_recipes, run_recipe); \
save_rows keeps collected data in a table the user can see. Close profiles you opened when done (stop_profile).";

fn error(id: Value, code: i64, message: impl Into<String>) -> Value {
  json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message.into() } })
}

fn result(id: Value, r: Value) -> Value {
  json!({ "jsonrpc": "2.0", "id": id, "result": r })
}

/// GET opens no event stream here, and there is no session to DELETE.
pub async fn no_stream() -> Response {
  (StatusCode::METHOD_NOT_ALLOWED, [("allow", "POST")], "this MCP server answers POST only").into_response()
}

pub async fn handle(body: Bytes) -> Response {
  if !settings::get().mcp_enabled {
    return (StatusCode::FORBIDDEN, Json(error(Value::Null, -32000, "MCP is turned off in Camou Manager (Automation > API)"))).into_response();
  }
  let msg: Value = match serde_json::from_slice(&body) {
    Ok(v) => v,
    Err(e) => return (StatusCode::BAD_REQUEST, Json(error(Value::Null, -32700, format!("parse error: {e}")))).into_response(),
  };
  match msg {
    Value::Array(items) => {
      let mut out = Vec::new();
      for m in items {
        if let Some(r) = one(m).await {
          out.push(r);
        }
      }
      if out.is_empty() {
        StatusCode::ACCEPTED.into_response()
      } else {
        Json(Value::Array(out)).into_response()
      }
    }
    m => match one(m).await {
      Some(r) => Json(r).into_response(),
      // A notification or a client's response: nothing to say back.
      None => StatusCode::ACCEPTED.into_response(),
    },
  }
}

/// One JSON-RPC message; None for notifications and responses.
pub async fn one(m: Value) -> Option<Value> {
  let Some(method) = m["method"].as_str() else {
    // A response to something we never ask, or junk.
    return m.get("id").filter(|_| m.get("result").is_none() && m.get("error").is_none()).map(|id| error(id.clone(), -32600, "invalid request"));
  };
  let id = m.get("id").cloned()?;
  let params = &m["params"];
  Some(match method {
    "initialize" => {
      let asked = params["protocolVersion"].as_str().unwrap_or("");
      let version = PROTOCOL_VERSIONS.iter().find(|v| **v == asked).copied().unwrap_or(PROTOCOL_VERSIONS[0]);
      result(
        id,
        json!({
          "protocolVersion": version,
          "capabilities": { "tools": { "listChanged": false } },
          "serverInfo": { "name": "camou-manager", "title": "Camou Manager", "version": env!("CARGO_PKG_VERSION") },
          "instructions": INSTRUCTIONS,
        }),
      )
    }
    "ping" => result(id, json!({})),
    "tools/list" => result(id, json!({ "tools": tools::mcp_definitions() })),
    "tools/call" => {
      let Some(name) = params["name"].as_str() else { return Some(error(id, -32602, "params.name is required")) };
      tracing::info!(target: "api", tool = name, "MCP tool call");
      let out = tools::call(name, params["arguments"].clone(), &Scope { profiles: None, source: "mcp".into(), ..Default::default() }).await;
      result(id, out.to_value())
    }
    "resources/list" => result(id, json!({ "resources": [] })),
    "resources/templates/list" => result(id, json!({ "resourceTemplates": [] })),
    "prompts/list" => result(id, json!({ "prompts": [] })),
    other => error(id, -32601, format!("method not found: {other}")),
  })
}

#[cfg(test)]
mod tests {
  use super::*;

  fn run(m: Value) -> Option<Value> {
    tauri::async_runtime::block_on(one(m))
  }

  #[test]
  fn handshake_and_listing() {
    let r = run(json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "t", "version": "1" } } })).unwrap();
    assert_eq!(r["result"]["protocolVersion"], "2025-06-18");
    assert_eq!(r["result"]["serverInfo"]["name"], "camou-manager");
    let r = run(json!({ "jsonrpc": "2.0", "id": 2, "method": "initialize", "params": { "protocolVersion": "1999-01-01" } })).unwrap();
    assert_eq!(r["result"]["protocolVersion"], PROTOCOL_VERSIONS[0]);
    assert!(run(json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).is_none());
    let r = run(json!({ "jsonrpc": "2.0", "id": "a", "method": "tools/list" })).unwrap();
    let list = r["result"]["tools"].as_array().unwrap();
    assert!(list.iter().any(|t| t["name"] == "browser_snapshot" && t["inputSchema"]["type"] == "object"));
    let r = run(json!({ "jsonrpc": "2.0", "id": 3, "method": "nope" })).unwrap();
    assert_eq!(r["error"]["code"], -32601);
    let r = run(json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {} })).unwrap();
    assert_eq!(r["error"]["code"], -32602);
  }

  #[test]
  fn bad_tool_input_is_a_tool_error() {
    let r = run(json!({ "jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": { "name": "browser_click", "arguments": { "profile": "x" } } })).unwrap();
    assert_eq!(r["result"]["isError"], true);
    assert!(r["result"]["content"][0]["text"].as_str().unwrap().contains("ref is required"));
    let r = run(json!({ "jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": { "name": "fly", "arguments": {} } })).unwrap();
    assert_eq!(r["result"]["isError"], true);
  }
}

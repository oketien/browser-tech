//! Settings from the environment (CAMOU_SYNC_*), all with defaults.

use std::net::SocketAddr;
use std::path::PathBuf;

#[derive(Debug, Clone)]
pub struct Config {
  pub addr: SocketAddr,
  pub data_dir: PathBuf,
  /// open, invite or closed, until an admin changes it in the app.
  pub signup: String,
  /// Per space; 0: no limit.
  pub quota_bytes: u64,
  /// Versions kept of each object beyond `keep_days`.
  pub keep_versions: u32,
  pub keep_days: u32,
  pub max_object_bytes: usize,
  pub max_blob_bytes: usize,
  /// Read the client's address from X-Forwarded-For (behind a reverse proxy).
  pub trust_proxy: bool,
}

impl Default for Config {
  fn default() -> Self {
    Self {
      addr: "0.0.0.0:8787".parse().unwrap(),
      data_dir: PathBuf::from("data"),
      signup: "invite".into(),
      quota_bytes: 0,
      keep_versions: 20,
      keep_days: 30,
      max_object_bytes: 8 << 20,
      max_blob_bytes: 8 << 20,
      trust_proxy: false,
    }
  }
}

fn var(name: &str) -> Option<String> {
  std::env::var(name).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

impl Config {
  pub fn from_env() -> anyhow::Result<Self> {
    let mut c = Self::default();
    if let Some(v) = var("CAMOU_SYNC_ADDR") {
      c.addr = v.parse().map_err(|_| anyhow::anyhow!("CAMOU_SYNC_ADDR must look like 0.0.0.0:8787"))?;
    }
    if let Some(v) = var("CAMOU_SYNC_DATA") {
      c.data_dir = PathBuf::from(v);
    }
    if let Some(v) = var("CAMOU_SYNC_SIGNUP") {
      if !["open", "invite", "closed"].contains(&v.as_str()) {
        anyhow::bail!("CAMOU_SYNC_SIGNUP must be open, invite or closed");
      }
      c.signup = v;
    }
    if let Some(v) = var("CAMOU_SYNC_QUOTA_GB") {
      let gb: f64 = v.parse().map_err(|_| anyhow::anyhow!("CAMOU_SYNC_QUOTA_GB must be a number"))?;
      c.quota_bytes = (gb * 1024.0 * 1024.0 * 1024.0) as u64;
    }
    if let Some(v) = var("CAMOU_SYNC_KEEP_VERSIONS") {
      c.keep_versions = v.parse::<u32>().map_err(|_| anyhow::anyhow!("CAMOU_SYNC_KEEP_VERSIONS must be a number"))?.max(1);
    }
    if let Some(v) = var("CAMOU_SYNC_KEEP_DAYS") {
      c.keep_days = v.parse().map_err(|_| anyhow::anyhow!("CAMOU_SYNC_KEEP_DAYS must be a number"))?;
    }
    if let Some(v) = var("CAMOU_SYNC_TRUST_PROXY") {
      c.trust_proxy = matches!(v.as_str(), "1" | "true" | "yes");
    }
    Ok(c)
  }
}

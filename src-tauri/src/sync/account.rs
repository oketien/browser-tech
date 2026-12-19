//! The sync account on this device: signing up, in and out, by password, by
//! a code approved on another device, or with the recovery code.

use anyhow::{anyhow, bail, Result};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::api::{self, Api};
use super::crypto::{self, KeyPair};
use crate::paths;
use crate::profiles::coded;

const PRIVATE_KEY_AAD: &[u8] = b"camou-sync/private-key";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Account {
  pub server: String,
  pub email: String,
  pub user_id: String,
  pub name: String,
  pub is_admin: bool,
  pub token: String,
  pub session_id: String,
  /// The account's X25519 private key. This file is readable by this user only.
  pub private_key: String,
  pub public_key: String,
}

impl Account {
  pub fn api(&self) -> Api {
    Api::new(&self.server, Some(self.token.clone()))
  }
  pub fn keypair(&self) -> Result<KeyPair> {
    KeyPair::from_b64(&self.private_key)
  }
  /// For the window: no token, no key.
  pub fn view(&self) -> Value {
    json!({ "server": self.server, "email": self.email, "userId": self.user_id, "name": self.name, "isAdmin": self.is_admin,
      "insecure": api::is_insecure_remote(&self.server), "fingerprint": crypto::key_fingerprint(&self.public_key) })
  }
}

fn file() -> std::path::PathBuf {
  super::dir().join("account.json")
}

/// Kept sealed in the file (see vault.rs): the private key opens everything
/// the account syncs.
const SECRET_FIELDS: &[&str] = &["token", "privateKey"];

/// The account this device is signed in to. None also while the vault is
/// shut: a sealed key is no key.
pub fn load() -> Option<Account> {
  let (a, found) = std::fs::read(file()).ok().and_then(|b| crate::vault::from_slice_sealed::<Account>(&b, SECRET_FIELDS).ok())?;
  let sealed = a.token.starts_with(crate::vault::PREFIX) || a.private_key.starts_with(crate::vault::PREFIX);
  if sealed || a.token.is_empty() || a.private_key.is_empty() {
    return None;
  }
  if found.plain > 0 && crate::vault::ready() {
    let _ = store(&a);
  }
  Some(a)
}

pub fn store(a: &Account) -> Result<()> {
  std::fs::create_dir_all(super::dir())?;
  paths::write_atomic(&file(), &crate::vault::to_vec_sealed(a, SECRET_FIELDS)?)?;
  Ok(())
}

/// Is there an account file (readable or not)?
pub fn stored() -> bool {
  file().exists()
}

pub fn forget() {
  let _ = std::fs::remove_file(file());
}

/// From a sign-in answer and the private key the device now holds.
fn account_from(server: &str, res: &Value, me: &KeyPair) -> Result<Account> {
  let public = res["keys"]["publicKey"].as_str().unwrap_or("");
  if !public.is_empty() && public != me.public_b64() {
    bail!("the account's keys do not match; sign in again");
  }
  let u = &res["user"];
  Ok(Account {
    server: server.to_string(),
    email: u["email"].as_str().unwrap_or("").into(),
    user_id: u["id"].as_str().unwrap_or("").into(),
    name: u["name"].as_str().unwrap_or("").into(),
    is_admin: u["isAdmin"].as_bool().unwrap_or(false),
    token: res["token"].as_str().ok_or_else(|| anyhow!("the server did not sign this device in"))?.into(),
    session_id: res["sessionId"].as_str().unwrap_or("").into(),
    private_key: crypto::b64(&*me.secret_bytes()),
    public_key: me.public_b64(),
  })
}

/// What a new password needs: salt, settings, sign-in key, the private key
/// sealed with the key from the password.
fn new_secret(password: &str, me: &KeyPair) -> Result<Value> {
  check_password(password)?;
  let salt = crate::profiles::secure::random_bytes::<16>();
  let kdf = crypto::default_kdf();
  let keys = crypto::password_keys(&crypto::master_key(password, &salt, &kdf)?);
  Ok(json!({
    "authKey": crypto::b64(&*keys.auth),
    "salt": crypto::b64(&salt),
    "kdf": kdf,
    "privateKey": crypto::b64(&crypto::seal(&keys.enc, &*me.secret_bytes(), PRIVATE_KEY_AAD)),
  }))
}

pub fn check_password(password: &str) -> Result<()> {
  if password.chars().count() < 10 {
    return Err(coded("sync_weak_password", "use at least 10 characters for the sync password"));
  }
  Ok(())
}

async fn password_keys(api: &Api, email: &str, password: &str) -> Result<crypto::PasswordKeys> {
  let pre = api.post("/prelogin", json!({ "email": email })).await.map_err(|e| e.into_anyhow())?;
  let salt = crypto::unb64(pre["salt"].as_str().unwrap_or(""))?;
  let (pw, kdf) = (password.to_string(), pre["kdf"].clone());
  let master = tokio::task::spawn_blocking(move || crypto::master_key(&pw, &salt, &kdf)).await??;
  Ok(crypto::password_keys(&master))
}

pub struct Registered {
  pub account: Account,
  pub recovery_code: String,
}

pub async fn register(server: &str, email: &str, name: &str, password: &str, invite: &str) -> Result<Registered> {
  let server = api::normalize_server(server)?;
  let api = Api::new(&server, None);
  api.info().await.map_err(|e| e.into_anyhow())?;
  check_password(password)?;
  let me = KeyPair::generate();
  let pw = password.to_string();
  let secret = {
    let me2 = KeyPair::from_secret(*me.secret_bytes());
    tokio::task::spawn_blocking(move || new_secret(&pw, &me2)).await??
  };
  let recovery_code = crypto::new_recovery_code();
  let rk = crypto::recovery_keys(&recovery_code)?;
  let space_key = crate::profiles::secure::random_bytes::<32>();
  let mut body = json!({
    "email": email.trim(),
    "name": name.trim(),
    "publicKey": me.public_b64(),
    "recoveryAuth": crypto::b64(&*rk.auth),
    "recoveryKey": crypto::b64(&crypto::seal(&rk.enc, &*me.secret_bytes(), PRIVATE_KEY_AAD)),
    "invite": invite.trim(),
    "device": api::device(),
    "spaceKey": crypto::b64(&crypto::seal_to(&me.public, &space_key)),
  });
  if let (Some(b), Some(s)) = (body.as_object_mut(), secret.as_object()) {
    b.extend(s.clone());
  }
  let res = api.post("/register", body).await.map_err(|e| e.into_anyhow())?;
  let account = account_from(&server, &res, &me)?;
  store(&account)?;
  Ok(Registered { account, recovery_code })
}

pub async fn login(server: &str, email: &str, password: &str) -> Result<Account> {
  let server = api::normalize_server(server)?;
  let api = Api::new(&server, None);
  api.info().await.map_err(|e| e.into_anyhow())?;
  let keys = password_keys(&api, email.trim(), password).await?;
  let res = api
    .post("/login", json!({ "email": email.trim(), "authKey": crypto::b64(&*keys.auth), "device": api::device() }))
    .await
    .map_err(|e| e.into_anyhow())?;
  let sealed = crypto::unb64(res["keys"]["privateKey"].as_str().unwrap_or(""))?;
  let raw = crypto::open(&keys.enc, &sealed, PRIVATE_KEY_AAD).map_err(|_| coded("sync_wrong_login", "could not open the account's keys with this password"))?;
  let me = KeyPair::from_secret(raw.as_slice().try_into().map_err(|_| anyhow!("bad private key"))?);
  let account = account_from(&server, &res, &me)?;
  store(&account)?;
  Ok(account)
}

/* ------------------------------------------------------------ device codes */

struct Waiting {
  server: String,
  device_code: String,
  key: KeyPair,
  interval: u64,
}

static WAITING: Lazy<Mutex<Option<Waiting>>> = Lazy::new(|| Mutex::new(None));

/// This device asks to be signed in by another one. Returns the code to
/// type there and the key code both screens show.
pub async fn device_start(server: &str) -> Result<Value> {
  let server = api::normalize_server(server)?;
  let api = Api::new(&server, None);
  api.info().await.map_err(|e| e.into_anyhow())?;
  let key = KeyPair::generate();
  let res = api.post("/device/start", json!({ "device": api::device(), "publicKey": key.public_b64() })).await.map_err(|e| e.into_anyhow())?;
  let out = json!({
    "userCode": res["userCode"],
    "expiresIn": res["expiresIn"],
    "fingerprint": crypto::key_fingerprint(&key.public_b64()),
  });
  *WAITING.lock() = Some(Waiting {
    server,
    device_code: res["deviceCode"].as_str().unwrap_or("").into(),
    key,
    interval: res["interval"].as_u64().unwrap_or(3).clamp(2, 30),
  });
  Ok(out)
}

pub fn device_cancel() {
  *WAITING.lock() = None;
}

/// One check: None while waiting, the account once approved.
pub async fn device_poll() -> Result<Option<Account>> {
  let (server, code, interval) = {
    let w = WAITING.lock();
    let Some(w) = w.as_ref() else { bail!("no sign-in is waiting") };
    (w.server.clone(), w.device_code.clone(), w.interval)
  };
  tokio::time::sleep(std::time::Duration::from_secs(interval)).await;
  let res = match Api::new(&server, None).post("/device/poll", json!({ "deviceCode": code })).await {
    Ok(r) => r,
    Err(e) if e.is("offline") => return Ok(None),
    Err(e) => {
      device_cancel();
      return Err(e.into_anyhow());
    }
  };
  if res["status"] != json!("approved") {
    return Ok(None);
  }
  let w = WAITING.lock().take().ok_or_else(|| anyhow!("the sign-in was cancelled"))?;
  let sealed = crypto::unb64(res["sealed"].as_str().unwrap_or(""))?;
  let raw = crypto::open_sealed(&w.key, &sealed).map_err(|_| anyhow!("could not open the keys the other device sent"))?;
  let me = KeyPair::from_secret(raw.as_slice().try_into().map_err(|_| anyhow!("bad private key"))?);
  let account = account_from(&server, &res, &me)?;
  store(&account)?;
  Ok(Some(account))
}

pub fn device_waiting() -> bool {
  WAITING.lock().is_some()
}

/// On a signed-in device: who is asking.
pub async fn device_lookup(a: &Account, user_code: &str) -> Result<Value> {
  let code: String = user_code.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
  let res = a.api().get(&format!("/device/lookup?userCode={code}")).await.map_err(|e| e.into_anyhow())?;
  let public = res["publicKey"].as_str().unwrap_or("");
  Ok(json!({ "device": res["device"], "createdAt": res["createdAt"], "fingerprint": crypto::key_fingerprint(public), "publicKey": public }))
}

pub async fn device_approve(a: &Account, user_code: &str, public_key: &str) -> Result<()> {
  let to = crypto::public_from_b64(public_key)?;
  let sealed = crypto::seal_to(&to, &*a.keypair()?.secret_bytes());
  a.api().post("/device/approve", json!({ "userCode": user_code, "sealed": crypto::b64(&sealed) })).await.map_err(|e| e.into_anyhow())?;
  Ok(())
}

pub async fn device_deny(a: &Account, user_code: &str) -> Result<()> {
  a.api().post("/device/deny", json!({ "userCode": user_code })).await.map_err(|e| e.into_anyhow())?;
  Ok(())
}

/* ------------------------------------------------------------ recovery, password */

/// Set a new password with the recovery code. The used code is replaced by
/// the new one returned (an old server keeps the old code: then `None`).
pub async fn recover(server: &str, email: &str, code: &str, new_password: &str) -> Result<(Account, Option<String>)> {
  let server = api::normalize_server(server)?;
  let api = Api::new(&server, None);
  check_password(new_password)?;
  let rk = crypto::recovery_keys(code).map_err(|e| coded("sync_wrong_recovery", e))?;
  let proof = crypto::b64(&*rk.auth);
  let res = api.post("/recover", json!({ "email": email.trim(), "recoveryAuth": proof, "checkOnly": true })).await.map_err(|e| e.into_anyhow())?;
  let sealed = crypto::unb64(res["recoveryKey"].as_str().unwrap_or(""))?;
  let raw = crypto::open(&rk.enc, &sealed, PRIVATE_KEY_AAD).map_err(|_| coded("sync_wrong_recovery", "the recovery code does not open this account"))?;
  let me = KeyPair::from_secret(raw.as_slice().try_into().map_err(|_| anyhow!("bad private key"))?);
  let pw = new_password.to_string();
  let me2 = KeyPair::from_secret(*me.secret_bytes());
  let secret = tokio::task::spawn_blocking(move || new_secret(&pw, &me2)).await??;
  let next_code = crypto::new_recovery_code();
  let next = crypto::recovery_keys(&next_code)?;
  let res = api
    .post(
      "/recover",
      json!({
        "email": email.trim(),
        "recoveryAuth": proof,
        "new": secret,
        "newRecoveryAuth": crypto::b64(&*next.auth),
        "newRecoveryKey": crypto::b64(&crypto::seal(&next.enc, &*me.secret_bytes(), PRIVATE_KEY_AAD)),
        "device": api::device(),
      }),
    )
    .await
    .map_err(|e| e.into_anyhow())?;
  let account = account_from(&server, &res, &me)?;
  store(&account)?;
  // The server says the code changed by returning the new key it stored.
  let rotated = res["recoveryRotated"].as_bool().unwrap_or(false);
  Ok((account, rotated.then_some(next_code)))
}

pub async fn change_password(a: &Account, current: &str, new_password: &str, sign_out_others: bool) -> Result<()> {
  let api = a.api();
  let keys = password_keys(&api, &a.email, current).await?;
  let me = a.keypair()?;
  let pw = new_password.to_string();
  let secret = tokio::task::spawn_blocking(move || new_secret(&pw, &me)).await??;
  api
    .post("/account/password", json!({ "authKey": crypto::b64(&*keys.auth), "new": secret, "signOutOthers": sign_out_others }))
    .await
    .map_err(|e| match e.code() {
      "wrong_password" => coded("sync_wrong_password", "the current password is wrong"),
      _ => e.into_anyhow(),
    })?;
  Ok(())
}

pub async fn delete_account(a: &Account, password: &str) -> Result<()> {
  let api = a.api();
  let keys = password_keys(&api, &a.email, password).await?;
  api.call(reqwest::Method::DELETE, "/account", Some(json!({ "authKey": crypto::b64(&*keys.auth) }))).await.map_err(|e| e.into_anyhow())?;
  Ok(())
}

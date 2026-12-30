//! The vault: one random key that encrypts every secret the app writes to
//! disk (proxy passwords and configs, 2FA secrets, notes, API tokens, AI
//! keys, the sync account's private key).
//!
//! - The key lives in the system's key store: Secret Service on Linux,
//!   Keychain on macOS, Credential Manager on Windows. A portable copy, or a
//!   computer without a key store, keeps it in `vault.key` next to the data
//!   (readable by this user only), so the folder still moves as one.
//! - Secrets stay plain in memory; files get `vault1:<base64>` in their place
//!   (XChaCha20-Poly1305). A whole file (a sync base) gets a magic header.
//! - `vault.json` says where the key is and holds a value sealed with it, so
//!   a wrong or missing key is noticed rather than mistaken for no secrets.
//! - When the key store cannot be reached, nothing sealed is thrown away:
//!   sealed values stay as they are, new ones are written plain (and sealed
//!   at the next start that has the key), and sync waits.

use std::path::PathBuf;
use std::sync::mpsc;
use std::time::Duration;

use anyhow::{anyhow, bail, Result};
use once_cell::sync::OnceCell;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use zeroize::Zeroizing;

use crate::paths;
use crate::profiles::secure::{self, SecretKey};

pub const PREFIX: &str = "vault1:";
const FILE_MAGIC: &[u8; 8] = b"CAMOUVLT";
const CHECK: &[u8] = b"camou-manager vault v1";
const SERVICE: &str = "Camou Manager";
/// A key store that does not answer in this long counts as unreachable.
const STORE_WAIT: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Store {
  /// The system's key store.
  Keyring,
  /// vault.key in the data folder.
  File,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Health {
  Ready,
  /// The key store holds the key but did not give it (locked, not running).
  Unavailable,
  /// The key is gone (the key store was reset, or the data came from
  /// another computer): what it sealed cannot be read.
  Lost,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Meta {
  version: u32,
  /// Names the key in the key store; one per data folder.
  id: String,
  store: Option<Store>,
  /// CHECK sealed with the key.
  check: String,
}

struct Vault {
  key: Option<SecretKey>,
  store: Store,
  health: Health,
  /// What went wrong, for the log and the window.
  detail: String,
  /// Sealed values that did not open with the key there is (lost for good).
  lost_values: usize,
}

static VAULT: OnceCell<RwLock<Vault>> = OnceCell::new();
/// The key store gave the key after the start had given up waiting (the
/// person answered its unlock prompt late): a restart opens the vault.
static OPENED_LATE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn meta_file() -> PathBuf {
  paths::get().root.join("vault.json")
}

fn key_file() -> PathBuf {
  paths::get().root.join("vault.key")
}

/* ------------------------------------------------------------ key stores */

/// Asks the key store on a thread of its own: a Secret Service that waits
/// on an unlock prompt must not hold the app's start forever.
fn with_store<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
  let (tx, rx) = mpsc::channel();
  std::thread::spawn(move || {
    let _ = tx.send(f());
  });
  rx.recv_timeout(STORE_WAIT).map_err(|_| anyhow!("the key store did not answer"))?
}

/// A key store answer, waiting as long as it takes: Ok(None) when it has
/// no such entry.
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
fn store_get_now(id: &str) -> Result<Option<String>> {
  let entry = keyring::Entry::new(SERVICE, &format!("vault-{id}"))?;
  match entry.get_password() {
    Ok(v) => Ok(Some(v)),
    Err(keyring::Error::NoEntry) => Ok(None),
    Err(e) => Err(e.into()),
  }
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
fn store_set(id: &str, value: &str) -> Result<()> {
  let (id, value) = (id.to_string(), Zeroizing::new(value.to_string()));
  with_store(move || {
    let entry = keyring::Entry::new(SERVICE, &format!("vault-{id}"))?;
    entry.set_password(&value)?;
    // Some stores accept a write they do not keep: read it back.
    match entry.get_password() {
      Ok(v) if v == *value => Ok(()),
      Ok(_) => bail!("the key store gave back something else"),
      Err(e) => Err(e.into()),
    }
  })
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
fn store_delete(id: &str) {
  let id = id.to_string();
  let _ = with_store(move || {
    keyring::Entry::new(SERVICE, &format!("vault-{id}"))?.delete_credential()?;
    Ok(())
  });
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn store_get_now(_id: &str) -> Result<Option<String>> {
  bail!("this system has no key store the app can use")
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn store_set(_id: &str, _value: &str) -> Result<()> {
  bail!("this system has no key store the app can use")
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn store_delete(_id: &str) {}

/// Use the system key store? Not for a portable copy (the key must travel
/// with the folder), nor when CAMOU_VAULT_STORE=file says so (tests, a
/// computer whose key store misbehaves).
fn wants_keyring() -> bool {
  !paths::get().portable && std::env::var("CAMOU_VAULT_STORE").map_or(true, |v| v != "file")
}

/* ------------------------------------------------------------ start */

fn encode_key(key: &SecretKey) -> Zeroizing<String> {
  Zeroizing::new(secure::b64(key.as_ref()))
}

fn decode_key(text: &str) -> Option<SecretKey> {
  let bytes = Zeroizing::new(secure::unb64(text.trim()).ok()?);
  let arr: [u8; 32] = bytes.as_slice().try_into().ok()?;
  Some(Zeroizing::new(arr))
}

fn checks(key: &SecretKey, meta: &Meta) -> bool {
  secure::unb64(&meta.check).ok().and_then(|b| secure::open(key, &b).ok()).is_some_and(|v| v.as_slice() == CHECK)
}

fn write_meta(meta: &Meta) -> Result<()> {
  paths::write_atomic(&meta_file(), &serde_json::to_vec_pretty(meta)?)?;
  Ok(())
}

fn read_key_file() -> Option<SecretKey> {
  std::fs::read_to_string(key_file()).ok().and_then(|t| decode_key(&t))
}

fn write_key_file(key: &SecretKey) -> Result<()> {
  paths::write_atomic(&key_file(), encode_key(key).as_bytes())?;
  Ok(())
}

/// Overwrite, then remove: a key file is not left readable on the disk.
fn remove_key_file() {
  let f = key_file();
  if f.exists() {
    let _ = paths::write_atomic(&f, &[0u8; 64]);
    let _ = std::fs::remove_file(&f);
  }
}

/// A new key, kept in the key store when there is one, else in a file.
fn create() -> Result<Vault> {
  let key: SecretKey = Zeroizing::new(secure::random_bytes());
  let id = data_encoding::HEXLOWER.encode(&secure::random_bytes::<12>());
  let mut detail = String::new();
  let store = if wants_keyring() {
    match store_set(&id, &encode_key(&key)) {
      Ok(()) => Store::Keyring,
      Err(e) => {
        detail = format!("{e:#}");
        Store::File
      }
    }
  } else {
    Store::File
  };
  if store == Store::File {
    write_key_file(&key)?;
  }
  let meta = Meta { version: 1, id, store: Some(store), check: secure::b64(&secure::seal(&key, CHECK)) };
  write_meta(&meta)?;
  Ok(Vault { key: Some(key), store, health: Health::Ready, detail, lost_values: 0 })
}

fn open_existing(meta: Meta) -> Vault {
  let store = meta.store.unwrap_or(Store::File);
  let fail = |health: Health, detail: String| Vault { key: None, store, health, detail, lost_values: 0 };
  match store {
    Store::File => {
      let Some(key) = read_key_file() else {
        return fail(Health::Lost, "vault.key is missing or damaged".into());
      };
      if !checks(&key, &meta) {
        return fail(Health::Lost, "vault.key does not match this data".into());
      }
      // A key store that works now takes the key over from the file (it was
      // not there, or not working, when the key was made).
      if wants_keyring() && store_set(&meta.id, &encode_key(&key)).is_ok() {
        let moved = Meta { store: Some(Store::Keyring), ..meta };
        if write_meta(&moved).is_ok() {
          remove_key_file();
          return Vault { key: Some(key), store: Store::Keyring, health: Health::Ready, detail: String::new(), lost_values: 0 };
        }
      }
      Vault { key: Some(key), store, health: Health::Ready, detail: String::new(), lost_values: 0 }
    }
    Store::Keyring => {
      // Asked on a thread of its own, which keeps waiting after the start
      // gives up: an unlock prompt answered late is still noticed.
      let (tx, rx) = mpsc::channel();
      let (id, check) = (meta.id.clone(), Meta { check: meta.check.clone(), ..Meta::default() });
      std::thread::spawn(move || {
        let got = store_get_now(&id);
        if let Err(mpsc::SendError(Ok(Some(text)))) = tx.send(got) {
          if decode_key(&text).is_some_and(|k| checks(&k, &check)) {
            OPENED_LATE.store(true, std::sync::atomic::Ordering::SeqCst);
            tracing::info!("the key store opened late; a restart opens the vault");
          }
        }
      });
      match rx.recv_timeout(STORE_WAIT).unwrap_or_else(|_| Err(anyhow!("the key store did not answer"))) {
        Ok(Some(text)) => match decode_key(&text).filter(|k| checks(k, &meta)) {
          Some(key) => Vault { key: Some(key), store, health: Health::Ready, detail: String::new(), lost_values: 0 },
          None => fail(Health::Lost, "the key store holds a key that does not match this data".into()),
        },
        Ok(None) => fail(Health::Lost, "the key store has no key for this data".into()),
        Err(e) => fail(Health::Unavailable, format!("{e:#}")),
      }
    }
  }
}

/// Opens (or, the first time, makes) the vault. Runs before anything reads
/// a file with secrets in it.
pub fn init() {
  let meta: Option<Meta> = std::fs::read(meta_file()).ok().and_then(|b| serde_json::from_slice(&b).ok());
  let vault = match meta {
    Some(m) if !m.check.is_empty() => open_existing(m),
    _ => create().unwrap_or_else(|e| Vault {
      key: None,
      store: Store::File,
      health: Health::Unavailable,
      detail: format!("could not make the vault: {e:#}"),
      lost_values: 0,
    }),
  };
  let _ = VAULT.set(RwLock::new(vault));
}

/// Says in the log how the vault opened (the log starts after `init`).
pub fn log_start() {
  let v = state();
  match v.health {
    Health::Ready if v.store == Store::File && !v.detail.is_empty() => {
      tracing::warn!(detail = %v.detail, "the system key store is not usable; the vault key is kept in vault.key")
    }
    Health::Ready => tracing::info!(store = ?v.store, "vault open"),
    Health::Unavailable => tracing::error!(detail = %v.detail, "the vault key store did not answer; secrets stay sealed and sync waits"),
    Health::Lost => tracing::error!(detail = %v.detail, "the vault key is gone; sealed secrets cannot be read"),
  }
}

fn state() -> parking_lot::RwLockReadGuard<'static, Vault> {
  VAULT.get().expect("vault::init runs at startup").read()
}

/// Can secrets be sealed and opened now?
pub fn ready() -> bool {
  VAULT.get().is_some_and(|v| v.read().health == Health::Ready)
}

/* ------------------------------------------------------------ values */

/// Seal one secret for a file. Empty and already sealed values stay; with no
/// key the value stays plain (sealed at the next start that has the key).
pub fn seal_str(plain: &str) -> String {
  if plain.is_empty() || plain.starts_with(PREFIX) {
    return plain.to_string();
  }
  let Some(v) = VAULT.get() else { return plain.to_string() };
  let v = v.read();
  match &v.key {
    Some(key) => format!("{PREFIX}{}", secure::b64(&secure::seal(key, plain.as_bytes()))),
    None => plain.to_string(),
  }
}

/// What `open_str` found.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Opened {
  /// Values that were plain in the file (to seal now).
  pub plain: usize,
  /// Sealed values that did not open.
  pub lost: usize,
}

/// Open one value from a file. A plain one stays as it is (a file from
/// before the vault). One that does not open is dropped when the vault has
/// its key (it was sealed with a key that is gone), else kept sealed.
pub fn open_str(value: &mut String, found: &mut Opened) {
  match try_open(value) {
    Some(Tried::Plain) => found.plain += 1,
    Some(Tried::Lost) => {
      found.lost += 1;
      if let Some(v) = VAULT.get() {
        v.write().lost_values += 1;
      }
      value.clear();
    }
    _ => {}
  }
}

/// What became of one value `try_open` looked at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Tried {
  /// Not sealed (left as it is).
  Plain,
  /// Sealed with this vault's key: now plain.
  Opened,
  /// Sealed with a key this vault does not have (left as it is).
  Lost,
  /// Sealed, and this vault has no key to try (left as it is).
  NoKey,
}

/// Open `value` in place if it is sealed with this vault's key; None for an
/// empty value.
fn try_open(value: &mut String) -> Option<Tried> {
  if value.is_empty() {
    return None;
  }
  let Some(body) = value.strip_prefix(PREFIX) else { return Some(Tried::Plain) };
  let Some(v) = VAULT.get() else { return Some(Tried::NoKey) };
  let v = v.read();
  let Some(key) = v.key.as_ref() else { return Some(Tried::NoKey) };
  match secure::unb64(body).ok().and_then(|b| secure::open(key, &b).ok()).and_then(|p| String::from_utf8(p.to_vec()).ok()) {
    Some(plain) => {
      *value = plain;
      Some(Tried::Opened)
    }
    None => Some(Tried::Lost),
  }
}

/// Calls `f` on every value at `path` ("proxy.password", "totp.*.secret":
/// `*` is each element of an array or each value of an object).
fn walk(v: &mut Value, path: &[&str], f: &mut dyn FnMut(&mut Value)) {
  match path.split_first() {
    None => f(v),
    Some((&"*", rest)) => match v {
      Value::Array(a) => a.iter_mut().for_each(|x| walk(x, rest, f)),
      Value::Object(o) => o.values_mut().for_each(|x| walk(x, rest, f)),
      _ => {}
    },
    Some((key, rest)) => {
      if let Some(x) = v.get_mut(*key) {
        walk(x, rest, f);
      }
    }
  }
}

/// Seal the strings at `fields` (dotted paths) of a document about to be
/// written. Passwords, tokens and keys among them (new ones too) are hidden
/// from the log from now on.
pub fn seal_fields(doc: &mut Value, fields: &[&str]) {
  for field in fields {
    let path: Vec<&str> = field.split('.').collect();
    let hide = hidden_in_log(field);
    walk(doc, &path, &mut |x| {
      if let Value::String(s) = x {
        if hide && !s.starts_with(PREFIX) {
          crate::logging::hide(s);
        }
        let sealed = seal_str(s);
        *s = sealed;
      }
    });
  }
}

/// Fields whose values the log hides wherever they turn up (not names or
/// notes: those would hide ordinary words).
fn hidden_in_log(field: &str) -> bool {
  let last = field.rsplit('.').next().unwrap_or(field).to_ascii_lowercase();
  ["password", "secret", "token", "key", "rotateurl"].iter().any(|w| last.contains(w))
}

/// Open the strings at `fields` of a document just read; passwords, tokens
/// and keys it held are also hidden from the log from now on.
pub fn open_fields(doc: &mut Value, fields: &[&str]) -> Opened {
  let mut found = Opened::default();
  for field in fields {
    let path: Vec<&str> = field.split('.').collect();
    let hide = hidden_in_log(field);
    walk(doc, &path, &mut |x| {
      if let Value::String(s) = x {
        open_str(s, &mut found);
        if hide && !s.starts_with(PREFIX) {
          crate::logging::hide(s);
        }
      }
    });
  }
  found
}

/// Open the strings at `fields` of a document that comes from elsewhere: a
/// file exported or backed up on another computer (or by a version that left
/// them sealed with that computer's key). What is sealed with this vault's key
/// opens; what is sealed with another key cannot, and is cleared without being
/// counted as this vault's loss (its own files are fine). Without a key (the
/// key store did not answer) sealed values stay as they are. Returns the
/// fields that kept no readable value, once each, for the caller to report.
pub fn open_foreign_fields(doc: &mut Value, fields: &[&str]) -> Vec<String> {
  let mut unopened = Vec::new();
  for field in fields {
    let path: Vec<&str> = field.split('.').collect();
    let hide = hidden_in_log(field);
    let mut missed = false;
    walk(doc, &path, &mut |x| {
      if let Value::String(s) = x {
        match try_open(s) {
          Some(Tried::Lost) => {
            s.clear();
            missed = true;
          }
          Some(Tried::NoKey) => missed = true,
          _ => {}
        }
        if hide && !s.is_empty() && !s.starts_with(PREFIX) {
          crate::logging::hide(s);
        }
      }
    });
    if missed {
      unopened.push(field.to_string());
    }
  }
  unopened
}

/// Values at `fields` of `doc` still sealed (a document opened while the
/// vault had no key): they can be read on this computer only.
pub fn count_sealed(doc: &Value, fields: &[&str]) -> usize {
  let mut doc = doc.clone();
  let mut n = 0;
  for field in fields {
    let path: Vec<&str> = field.split('.').collect();
    walk(&mut doc, &path, &mut |x| {
      if x.as_str().is_some_and(|s| s.starts_with(PREFIX)) {
        n += 1;
      }
    });
  }
  n
}

/// Serialize `value` with its secrets at `fields` sealed.
pub fn to_vec_sealed<T: Serialize>(value: &T, fields: &[&str]) -> Result<Vec<u8>> {
  let mut doc = serde_json::to_value(value)?;
  seal_fields(&mut doc, fields);
  Ok(serde_json::to_vec_pretty(&doc)?)
}

/// Read a document written by `to_vec_sealed` (or a plain one from before).
pub fn from_slice_sealed<T: serde::de::DeserializeOwned>(bytes: &[u8], fields: &[&str]) -> Result<(T, Opened)> {
  let mut doc: Value = serde_json::from_slice(bytes)?;
  let found = open_fields(&mut doc, fields);
  Ok((serde_json::from_value(doc)?, found))
}

/// Whole files (sync bases): magic, then the sealed bytes. Without a key
/// they are written plain.
pub fn seal_file(plain: &[u8]) -> Vec<u8> {
  let Some(v) = VAULT.get() else { return plain.to_vec() };
  let v = v.read();
  match &v.key {
    Some(key) => {
      let mut out = FILE_MAGIC.to_vec();
      out.extend(secure::seal(key, plain));
      out
    }
    None => plain.to_vec(),
  }
}

/// Whether `bytes` were written by `seal_file` with a key (not plain).
pub fn is_sealed_file(bytes: &[u8]) -> bool {
  bytes.starts_with(FILE_MAGIC.as_slice())
}

/// The plain bytes of a file from `seal_file`, or of a plain one.
pub fn open_file(bytes: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
  let Some(body) = bytes.strip_prefix(FILE_MAGIC.as_slice()) else { return Some(Zeroizing::new(bytes.to_vec())) };
  let v = VAULT.get()?.read();
  secure::open(v.key.as_ref()?, body).ok()
}

/* ------------------------------------------------------------ window */

/// How the vault is, for Settings → Security.
pub fn status() -> Value {
  let Some(v) = VAULT.get() else { return Value::Null };
  let v = v.read();
  json!({
    "health": v.health,
    "store": v.store,
    "portable": paths::get().portable,
    "keyringFallback": v.store == Store::File && v.health == Health::Ready && !v.detail.is_empty(),
    "detail": v.detail,
    "lostValues": v.lost_values,
    "openedLate": OPENED_LATE.load(std::sync::atomic::Ordering::SeqCst),
  })
}

/// Gives up the secrets the old key sealed: a new key from now on. The app
/// restarts after this, so every file is read again with the new key (what
/// does not open is dropped then).
pub fn reset() -> Result<Value> {
  let lock = VAULT.get().ok_or_else(|| anyhow!("the vault is not open"))?;
  if lock.read().health == Health::Ready {
    bail!("[bad_request] the vault is open; nothing to reset");
  }
  let old: Option<Meta> = std::fs::read(meta_file()).ok().and_then(|b| serde_json::from_slice(&b).ok());
  remove_key_file();
  let fresh = create()?;
  if let Some(m) = old.filter(|m| m.store == Some(Store::Keyring) && !m.id.is_empty()) {
    store_delete(&m.id);
  }
  *lock.write() = fresh;
  tracing::warn!("the vault was reset with a new key; secrets sealed with the old one are dropped");
  Ok(status())
}

#[cfg(test)]
pub(crate) fn init_for_tests() {
  let _ = VAULT.set(RwLock::new(Vault {
    key: Some(Zeroizing::new([9u8; 32])),
    store: Store::File,
    health: Health::Ready,
    detail: String::new(),
    lost_values: 0,
  }));
}

#[cfg(test)]
mod tests {
  use super::*;

  #[derive(Debug, Default, Serialize, Deserialize, PartialEq)]
  #[serde(default)]
  struct Doc {
    name: String,
    proxy: Proxy,
    totp: Vec<Totp>,
  }
  #[derive(Debug, Default, Serialize, Deserialize, PartialEq)]
  #[serde(default)]
  struct Proxy {
    password: String,
  }
  #[derive(Debug, Default, Serialize, Deserialize, PartialEq)]
  #[serde(default)]
  struct Totp {
    secret: String,
  }

  const FIELDS: &[&str] = &["proxy.password", "totp.*.secret"];

  #[test]
  fn seals_fields_and_reads_them_back() {
    init_for_tests();
    let doc = Doc { name: "Shop".into(), proxy: Proxy { password: "hunter2-long".into() }, totp: vec![Totp { secret: "JBSWY3DPEHPK3PXP".into() }, Totp::default()] };
    let bytes = to_vec_sealed(&doc, FIELDS).unwrap();
    let text = String::from_utf8(bytes.clone()).unwrap();
    assert!(!text.contains("hunter2") && !text.contains("JBSWY3DP"), "{text}");
    assert!(text.contains("\"Shop\"") && text.matches(PREFIX).count() == 2, "{text}");
    let (back, found): (Doc, Opened) = from_slice_sealed(&bytes, FIELDS).unwrap();
    assert_eq!(back, doc);
    assert_eq!(found, Opened::default());
  }

  #[test]
  fn plain_files_from_before_still_read_and_are_counted() {
    init_for_tests();
    let (back, found): (Doc, Opened) = from_slice_sealed(br#"{"proxy":{"password":"old"},"totp":[{"secret":"S"}]}"#, FIELDS).unwrap();
    assert_eq!((back.proxy.password.as_str(), found.plain), ("old", 2));
  }

  #[test]
  fn a_value_from_another_key_is_dropped() {
    init_for_tests();
    let other: SecretKey = Zeroizing::new([1u8; 32]);
    let mut s = format!("{PREFIX}{}", secure::b64(&secure::seal(&other, b"x")));
    let mut found = Opened::default();
    open_str(&mut s, &mut found);
    assert_eq!((s.as_str(), found.lost), ("", 1));
  }

  #[test]
  fn foreign_documents_open_what_they_can_and_name_the_rest() {
    init_for_tests();
    let other: SecretKey = Zeroizing::new([1u8; 32]);
    let foreign = format!("{PREFIX}{}", secure::b64(&secure::seal(&other, b"from-another-machine")));
    let mut doc = json!({
      "proxy": { "password": seal_str("ours-long-pass") },
      "totp": [{ "secret": "PLAINSECRET" }, { "secret": foreign }],
    });
    let unopened = open_foreign_fields(&mut doc, FIELDS);
    assert_eq!(unopened, vec!["totp.*.secret".to_string()]);
    assert_eq!(doc["proxy"]["password"], "ours-long-pass");
    assert_eq!(doc["totp"][0]["secret"], "PLAINSECRET");
    assert_eq!(doc["totp"][1]["secret"], "");
    assert_eq!(count_sealed(&doc, FIELDS), 0);
    assert_eq!(count_sealed(&json!({ "proxy": { "password": seal_str("x") } }), FIELDS), 1);
  }

  #[test]
  fn sealing_twice_does_not_wrap() {
    init_for_tests();
    let once = seal_str("abc");
    assert_eq!(seal_str(&once), once);
    assert_eq!(seal_str(""), "");
  }

  #[test]
  fn whole_files_round_trip() {
    init_for_tests();
    let sealed = seal_file(b"{\"a\":1}");
    assert!(sealed.starts_with(FILE_MAGIC));
    assert_eq!(open_file(&sealed).unwrap().as_slice(), b"{\"a\":1}");
    assert_eq!(open_file(b"{}").unwrap().as_slice(), b"{}");
  }
}

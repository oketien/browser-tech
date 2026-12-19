//! End-to-end encryption for sync. The server only ever holds ciphertext.
//!
//! - The password and a per-account salt give a master key (Argon2id). From
//!   it: the sign-in key (sent to the server, which stores only its hash) and
//!   the key that encrypts the account's private key (never leaves the device).
//! - The account has an X25519 key pair. Each space has a random 32-byte key,
//!   sealed to the public key of every member.
//! - Objects: XChaCha20-Poly1305 with a key from the space key, bound to the
//!   space, kind and id, so the server cannot move one to another slot.
//! - File chunks: compressed, then encrypted with a nonce taken from the
//!   chunk's content, so the same chunk gives the same bytes and is stored
//!   once. Their ids are an HMAC of the content under a key from the space key.
//! - The recovery code (160 random bits) gives its own sign-in proof and a key
//!   that also encrypts the private key, to set a new password after losing it.

use std::io::{Read, Write};

use anyhow::{anyhow, bail, Result};
use argon2::{Algorithm, Argon2, Params, Version};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use data_encoding::{BASE32_NOPAD, BASE64, HEXLOWER};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroizing;

use crate::profiles::secure::random_bytes;

pub type Key = Zeroizing<[u8; 32]>;

pub fn default_kdf() -> Value {
  json!({ "alg": "argon2id", "m": 65536, "t": 3, "p": 1 })
}

fn hkdf(ikm: &[u8], info: &str) -> Key {
  let mut out = Zeroizing::new([0u8; 32]);
  Hkdf::<Sha256>::new(None, ikm).expand(info.as_bytes(), &mut *out).expect("32 bytes is a valid length");
  out
}

fn hmac(key: &[u8], data: &[u8]) -> [u8; 32] {
  let mut m = <Hmac<Sha256> as Mac>::new_from_slice(key).expect("any key length");
  m.update(data);
  m.finalize().into_bytes().into()
}

pub fn b64(b: &[u8]) -> String {
  BASE64.encode(b)
}

pub fn unb64(s: &str) -> Result<Vec<u8>> {
  BASE64.decode(s.trim().as_bytes()).map_err(|_| anyhow!("not base64"))
}

/* ------------------------------------------------------------ password */

/// The master key from the password. Takes about a second on purpose.
pub fn master_key(password: &str, salt: &[u8], kdf: &Value) -> Result<Key> {
  let m = kdf["m"].as_u64().unwrap_or(65536) as u32;
  let t = kdf["t"].as_u64().unwrap_or(3) as u32;
  let p = kdf["p"].as_u64().unwrap_or(1) as u32;
  if kdf["alg"].as_str().unwrap_or("argon2id") != "argon2id" || !(19_456..=1_048_576).contains(&m) || !(1..=10).contains(&t) || !(1..=8).contains(&p) {
    bail!("the server asked for key settings this app does not accept");
  }
  let params = Params::new(m, t, p, Some(32)).map_err(|e| anyhow!("{e}"))?;
  let mut out = Zeroizing::new([0u8; 32]);
  Argon2::new(Algorithm::Argon2id, Version::V0x13, params).hash_password_into(password.as_bytes(), salt, &mut *out).map_err(|e| anyhow!("{e}"))?;
  Ok(out)
}

pub struct PasswordKeys {
  /// Sent to sign in.
  pub auth: Key,
  /// Encrypts the private key; stays here.
  pub enc: Key,
}

pub fn password_keys(master: &Key) -> PasswordKeys {
  PasswordKeys { auth: hkdf(master.as_ref(), "camou-sync/auth"), enc: hkdf(master.as_ref(), "camou-sync/enc") }
}

/* ------------------------------------------------------------ recovery */

/// 160 bits shown as eight groups of four letters and digits.
pub fn new_recovery_code() -> String {
  let raw = BASE32_NOPAD.encode(&random_bytes::<20>());
  raw.as_bytes().chunks(4).map(|c| String::from_utf8_lossy(c).into_owned()).collect::<Vec<_>>().join("-")
}

pub fn recovery_keys(code: &str) -> Result<PasswordKeys> {
  // Base32 has no 0, 1 or 8: read them as the letters people mistake them for.
  let clean: String = code
    .chars()
    .filter(|c| c.is_ascii_alphanumeric())
    .map(|c| match c.to_ascii_uppercase() {
      '0' => 'O',
      '1' => 'I',
      '8' => 'B',
      u => u,
    })
    .collect();
  let raw = BASE32_NOPAD.decode(clean.as_bytes()).map_err(|_| anyhow!("the recovery code is not right"))?;
  if raw.len() != 20 {
    bail!("the recovery code is not right");
  }
  let master = hkdf(&raw, "camou-sync/recovery");
  Ok(PasswordKeys { auth: hkdf(master.as_ref(), "camou-sync/recovery-auth"), enc: hkdf(master.as_ref(), "camou-sync/recovery-enc") })
}

/* ------------------------------------------------------------ symmetric */

/// version 1 | nonce | ciphertext.
pub fn seal(key: &[u8; 32], plain: &[u8], aad: &[u8]) -> Vec<u8> {
  let nonce: [u8; 24] = random_bytes();
  let ct = XChaCha20Poly1305::new(key.into()).encrypt(XNonce::from_slice(&nonce), Payload { msg: plain, aad }).expect("encryption cannot fail");
  let mut out = Vec::with_capacity(1 + 24 + ct.len());
  out.push(1);
  out.extend_from_slice(&nonce);
  out.extend_from_slice(&ct);
  out
}

pub fn open(key: &[u8; 32], sealed: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
  if sealed.len() < 1 + 24 + 16 || sealed[0] != 1 {
    bail!("not something this app encrypted");
  }
  XChaCha20Poly1305::new(key.into())
    .decrypt(XNonce::from_slice(&sealed[1..25]), Payload { msg: &sealed[25..], aad })
    .map_err(|_| anyhow!("could not decrypt: wrong key or damaged data"))
}

/* ------------------------------------------------------------ key pairs */

pub struct KeyPair {
  pub secret: StaticSecret,
  pub public: PublicKey,
}

impl KeyPair {
  pub fn generate() -> Self {
    Self::from_secret(random_bytes::<32>())
  }
  pub fn from_secret(bytes: [u8; 32]) -> Self {
    let secret = StaticSecret::from(bytes);
    let public = PublicKey::from(&secret);
    Self { secret, public }
  }
  pub fn from_b64(s: &str) -> Result<Self> {
    let b: [u8; 32] = unb64(s)?.try_into().map_err(|_| anyhow!("bad private key"))?;
    Ok(Self::from_secret(b))
  }
  pub fn secret_bytes(&self) -> Key {
    Zeroizing::new(self.secret.to_bytes())
  }
  pub fn public_b64(&self) -> String {
    b64(self.public.as_bytes())
  }
}

pub fn public_from_b64(s: &str) -> Result<PublicKey> {
  let b: [u8; 32] = unb64(s)?.try_into().map_err(|_| anyhow!("bad public key"))?;
  Ok(PublicKey::from(b))
}

/// Encrypt to a public key: ephemeral public key | sealed.
pub fn seal_to(to: &PublicKey, plain: &[u8]) -> Vec<u8> {
  let eph = KeyPair::generate();
  let shared = eph.secret.diffie_hellman(to);
  let mut info = Vec::with_capacity(64);
  info.extend_from_slice(eph.public.as_bytes());
  info.extend_from_slice(to.as_bytes());
  let key = seal_key(shared.as_bytes(), &info);
  let mut out = eph.public.as_bytes().to_vec();
  out.extend(seal(&key, plain, &info));
  out
}

pub fn open_sealed(me: &KeyPair, sealed: &[u8]) -> Result<Vec<u8>> {
  if sealed.len() < 32 + 41 {
    bail!("damaged sealed key");
  }
  let eph = PublicKey::from(<[u8; 32]>::try_from(&sealed[..32]).expect("32 bytes"));
  let shared = me.secret.diffie_hellman(&eph);
  let mut info = Vec::with_capacity(64);
  info.extend_from_slice(eph.as_bytes());
  info.extend_from_slice(me.public.as_bytes());
  let key = seal_key(shared.as_bytes(), &info);
  open(&key, &sealed[32..], &info)
}

fn seal_key(shared: &[u8], info: &[u8]) -> Key {
  let mut out = Zeroizing::new([0u8; 32]);
  Hkdf::<Sha256>::new(Some(info), shared).expand(b"camou-sync/seal", &mut *out).expect("32 bytes");
  out
}

/// A short code both devices show while one signs the other in, so a
/// tampering server would be noticed: the same key gives the same code.
pub fn key_fingerprint(public_b64: &str) -> String {
  let h = hmac(b"camou-sync/fingerprint", public_b64.trim().as_bytes());
  let n = u32::from_be_bytes([h[0], h[1], h[2], h[3]]) % 1_000_000;
  format!("{:03} {:03}", n / 1000, n % 1000)
}

/* ------------------------------------------------------------ spaces */

/// What a space key encrypts with.
pub struct SpaceKey {
  object: Key,
  chunk: Key,
  chunk_id: Key,
  chunk_nonce: Key,
}

impl SpaceKey {
  pub fn new(raw: &[u8; 32]) -> Self {
    Self {
      object: hkdf(raw, "camou-sync/object"),
      chunk: hkdf(raw, "camou-sync/chunk"),
      chunk_id: hkdf(raw, "camou-sync/chunk-id"),
      chunk_nonce: hkdf(raw, "camou-sync/chunk-nonce"),
    }
  }

  fn aad(space: &str, kind: &str, id: &str) -> Vec<u8> {
    format!("camou-sync/1/{space}/{kind}/{id}").into_bytes()
  }

  pub fn seal_object(&self, space: &str, kind: &str, id: &str, plain: &[u8]) -> Vec<u8> {
    seal(&self.object, plain, &Self::aad(space, kind, id))
  }

  pub fn open_object(&self, space: &str, kind: &str, id: &str, sealed: &[u8]) -> Result<Vec<u8>> {
    open(&self.object, sealed, &Self::aad(space, kind, id))
  }

  /// The id a chunk is stored under: hex of a keyed hash of its content.
  pub fn chunk_id(&self, plain: &[u8]) -> String {
    HEXLOWER.encode(&hmac(self.chunk_id.as_ref(), plain))
  }

  /// Compressed and encrypted; the same chunk always gives the same bytes.
  pub fn seal_chunk(&self, id: &str, plain: &[u8]) -> Vec<u8> {
    let mut z = flate2::write::DeflateEncoder::new(Vec::with_capacity(plain.len() / 2), flate2::Compression::fast());
    z.write_all(plain).expect("writing to memory");
    let packed = z.finish().expect("writing to memory");
    let nonce: [u8; 24] = hmac(self.chunk_nonce.as_ref(), plain)[..24].try_into().expect("24 bytes");
    let ct = XChaCha20Poly1305::new(self.chunk.as_ref().into())
      .encrypt(XNonce::from_slice(&nonce), Payload { msg: &packed, aad: id.as_bytes() })
      .expect("encryption cannot fail");
    let mut out = Vec::with_capacity(25 + ct.len());
    out.push(1);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ct);
    out
  }

  pub fn open_chunk(&self, id: &str, sealed: &[u8], max: usize) -> Result<Vec<u8>> {
    let packed = open(&self.chunk, sealed, id.as_bytes())?;
    let mut out = Vec::new();
    flate2::read::DeflateDecoder::new(packed.as_slice()).take(max as u64 + 1).read_to_end(&mut out)?;
    if out.len() > max {
      bail!("a file chunk is bigger than it may be");
    }
    if self.chunk_id(&out) != id {
      bail!("a file chunk does not match its id");
    }
    Ok(out)
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn password_and_recovery_keys() {
    let salt = random_bytes::<16>();
    let kdf = json!({ "alg": "argon2id", "m": 19456, "t": 1, "p": 1 });
    let a = password_keys(&master_key("mật khẩu", &salt, &kdf).unwrap());
    let b = password_keys(&master_key("mật khẩu", &salt, &kdf).unwrap());
    let c = password_keys(&master_key("mật khẩu!", &salt, &kdf).unwrap());
    assert_eq!(*a.auth, *b.auth);
    assert_ne!(*a.auth, *c.auth);
    assert_ne!(*a.auth, *a.enc);
    assert!(master_key("x", &salt, &json!({ "alg": "scrypt" })).is_err());

    let code = new_recovery_code();
    assert_eq!(code.len(), 39);
    let r1 = recovery_keys(&code).unwrap();
    let r2 = recovery_keys(&code.to_lowercase().replace('-', " ")).unwrap();
    assert_eq!(*r1.auth, *r2.auth);
    let r3 = recovery_keys(&code.replace('O', "0").replace('I', "1").replace('B', "8")).unwrap();
    assert_eq!(*r1.auth, *r3.auth);
    assert!(recovery_keys("ABCD-EFGH").is_err());
  }

  #[test]
  fn keys_seal_and_open() {
    let me = KeyPair::generate();
    let other = KeyPair::generate();
    let space_key = random_bytes::<32>();
    let sealed = seal_to(&me.public, &space_key);
    assert_eq!(open_sealed(&me, &sealed).unwrap(), space_key);
    assert!(open_sealed(&other, &sealed).is_err());
    let again = KeyPair::from_b64(&b64(&*me.secret_bytes())).unwrap();
    assert_eq!(again.public_b64(), me.public_b64());
    assert_eq!(key_fingerprint(&me.public_b64()), key_fingerprint(&again.public_b64()));
    assert_eq!(key_fingerprint(&me.public_b64()).len(), 7);

    let enc = random_bytes::<32>();
    let wrapped = seal(&enc, &*me.secret_bytes(), b"account");
    assert_eq!(open(&enc, &wrapped, b"account").unwrap(), me.secret_bytes().to_vec());
    assert!(open(&enc, &wrapped, b"other").is_err());
  }

  #[test]
  fn objects_are_bound_to_their_slot() {
    let k = SpaceKey::new(&random_bytes::<32>());
    let s = k.seal_object("sp", "proxy", "p1", b"{\"host\":\"1.2.3.4\"}");
    assert_eq!(k.open_object("sp", "proxy", "p1", &s).unwrap(), b"{\"host\":\"1.2.3.4\"}");
    assert!(k.open_object("sp", "proxy", "p2", &s).is_err(), "moved to another id");
    assert!(k.open_object("sp", "group", "p1", &s).is_err(), "moved to another kind");
    let other = SpaceKey::new(&random_bytes::<32>());
    assert!(other.open_object("sp", "proxy", "p1", &s).is_err());
  }

  #[test]
  fn chunks_dedupe_and_check_themselves() {
    let k = SpaceKey::new(&random_bytes::<32>());
    let data = b"cookies ".repeat(10_000);
    let id = k.chunk_id(&data);
    assert_eq!(id.len(), 64);
    let a = k.seal_chunk(&id, &data);
    let b = k.seal_chunk(&id, &data);
    assert_eq!(a, b, "same content, same bytes");
    assert!(a.len() < data.len() / 10, "compressed");
    assert_eq!(k.open_chunk(&id, &a, data.len()).unwrap(), data);
    assert!(k.open_chunk(&id, &a, 100).is_err(), "bigger than allowed");
    let other_id = k.chunk_id(b"else");
    assert!(k.open_chunk(&other_id, &a, data.len()).is_err());
    let other = SpaceKey::new(&random_bytes::<32>());
    assert_ne!(other.chunk_id(&data), id, "ids depend on the key");
  }
}

//! Passwords, encryption and one-time codes.
//!
//! - A profile password becomes a key with Argon2id; the key encrypts the
//!   profile's secrets (proxy, notes, TOTP) and, when asked, its browser data.
//! - Small values use XChaCha20-Poly1305 with a random nonce. Large ones
//!   (a data folder, an export) use the same cipher as a STREAM of 1 MiB
//!   chunks, so a file of any size is encrypted without holding it in memory.
//! - TOTP codes follow RFC 6238 (SHA-1, SHA-256, SHA-512).

use std::io::{self, Read, Write};

use argon2::{Algorithm, Argon2, Params, Version};
use chacha20poly1305::aead::rand_core::RngCore;
use chacha20poly1305::aead::stream::{DecryptorBE32, EncryptorBE32};
use chacha20poly1305::aead::{Aead, KeyInit, OsRng};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use data_encoding::{BASE32_NOPAD, BASE64};
use hmac::{Hmac, Mac};
use zeroize::Zeroizing;

pub type SecretKey = Zeroizing<[u8; 32]>;

const CHUNK: usize = 1 << 20;
const TAG: usize = 16;
/// XChaCha's 24-byte nonce less STREAM's 5 bytes of counter and flag.
const STREAM_NONCE: usize = 19;
/// Header of a password-protected file (an export or a backup).
pub const FILE_MAGIC: &[u8; 8] = b"CAMOUENC";
const FILE_VERSION: u8 = 1;
const LOCK_CHECK: &[u8] = b"camou-manager profile lock v1";

pub fn random_bytes<const N: usize>() -> [u8; N] {
  let mut b = [0u8; N];
  OsRng.fill_bytes(&mut b);
  b
}

pub fn b64(bytes: &[u8]) -> String {
  BASE64.encode(bytes)
}

pub fn unb64(s: &str) -> anyhow::Result<Vec<u8>> {
  Ok(BASE64.decode(s.as_bytes())?)
}

/// Argon2id with OWASP's minimum (19 MiB, 2 passes): about 50 ms here.
pub fn derive_key(password: &str, salt: &[u8]) -> anyhow::Result<SecretKey> {
  let params = Params::new(19 * 1024, 2, 1, Some(32)).map_err(|e| anyhow::anyhow!("{e}"))?;
  let mut out = Zeroizing::new([0u8; 32]);
  Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
    .hash_password_into(password.as_bytes(), salt, &mut *out)
    .map_err(|e| anyhow::anyhow!("{e}"))?;
  Ok(out)
}

/// Nonce then ciphertext.
pub fn seal(key: &SecretKey, plain: &[u8]) -> Vec<u8> {
  let nonce: [u8; 24] = random_bytes();
  let cipher = XChaCha20Poly1305::new(key.as_ref().into());
  let mut out = nonce.to_vec();
  out.extend(cipher.encrypt(XNonce::from_slice(&nonce), plain).expect("encryption does not fail"));
  out
}

pub fn open(key: &SecretKey, data: &[u8]) -> anyhow::Result<Zeroizing<Vec<u8>>> {
  if data.len() < 24 + TAG {
    anyhow::bail!("encrypted value is too short");
  }
  let cipher = XChaCha20Poly1305::new(key.as_ref().into());
  cipher
    .decrypt(XNonce::from_slice(&data[..24]), &data[24..])
    .map(Zeroizing::new)
    .map_err(|_| anyhow::anyhow!("wrong password or damaged data"))
}

/// What a locked profile stores to check a password: the salt and a known
/// value sealed with the key.
pub fn new_lock(password: &str) -> anyhow::Result<(String, String, SecretKey)> {
  let salt: [u8; 16] = random_bytes();
  let key = derive_key(password, &salt)?;
  let check = seal(&key, LOCK_CHECK);
  Ok((b64(&salt), b64(&check), key))
}

pub fn unlock(password: &str, salt_b64: &str, check_b64: &str) -> anyhow::Result<Option<SecretKey>> {
  let key = derive_key(password, &unb64(salt_b64)?)?;
  match open(&key, &unb64(check_b64)?) {
    Ok(v) if v.as_slice() == LOCK_CHECK => Ok(Some(key)),
    _ => Ok(None),
  }
}

/// Fill `buf` from `r` as far as it goes; the count read (short only at the end).
fn read_full(r: &mut impl Read, buf: &mut [u8]) -> io::Result<usize> {
  let mut n = 0;
  while n < buf.len() {
    match r.read(&mut buf[n..]) {
      Ok(0) => break,
      Ok(k) => n += k,
      Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
      Err(e) => return Err(e),
    }
  }
  Ok(n)
}

fn io_err(msg: &str) -> io::Error {
  io::Error::new(io::ErrorKind::InvalidData, msg.to_string())
}

/// Encrypt `r` into `w`: nonce prefix, then chunks. Reads one chunk ahead to
/// mark the last one, so a truncated file never decrypts.
pub fn encrypt_stream(key: &SecretKey, r: &mut impl Read, w: &mut impl Write) -> io::Result<u64> {
  let prefix: [u8; STREAM_NONCE] = random_bytes();
  w.write_all(&prefix)?;
  let aead = XChaCha20Poly1305::new(key.as_ref().into());
  let mut enc = EncryptorBE32::from_aead(aead, prefix.as_ref().into());
  let mut cur = vec![0u8; CHUNK];
  let mut next = vec![0u8; CHUNK];
  let mut cur_len = read_full(r, &mut cur)?;
  let mut total = cur_len as u64;
  loop {
    let next_len = if cur_len == CHUNK { read_full(r, &mut next)? } else { 0 };
    if next_len == 0 {
      let ct = enc.encrypt_last(&cur[..cur_len]).map_err(|_| io_err("encryption failed"))?;
      w.write_all(&ct)?;
      return Ok(total);
    }
    let ct = enc.encrypt_next(&cur[..cur_len]).map_err(|_| io_err("encryption failed"))?;
    w.write_all(&ct)?;
    std::mem::swap(&mut cur, &mut next);
    cur_len = next_len;
    total += next_len as u64;
  }
}

pub fn decrypt_stream(key: &SecretKey, r: &mut impl Read, w: &mut impl Write) -> io::Result<u64> {
  let mut prefix = [0u8; STREAM_NONCE];
  if read_full(r, &mut prefix)? != STREAM_NONCE {
    return Err(io_err("encrypted file is too short"));
  }
  let aead = XChaCha20Poly1305::new(key.as_ref().into());
  let mut dec = DecryptorBE32::from_aead(aead, prefix.as_ref().into());
  let size = CHUNK + TAG;
  let mut cur = vec![0u8; size];
  let mut next = vec![0u8; size];
  let mut cur_len = read_full(r, &mut cur)?;
  let mut total = 0u64;
  loop {
    let next_len = if cur_len == size { read_full(r, &mut next)? } else { 0 };
    let wrong = || io_err("wrong password or damaged file");
    if next_len == 0 {
      let plain = dec.decrypt_last(&cur[..cur_len]).map_err(|_| wrong())?;
      w.write_all(&plain)?;
      return Ok(total + plain.len() as u64);
    }
    let plain = dec.decrypt_next(&cur[..cur_len]).map_err(|_| wrong())?;
    w.write_all(&plain)?;
    total += plain.len() as u64;
    std::mem::swap(&mut cur, &mut next);
    cur_len = next_len;
  }
}

/// Password-protected file: magic, version, salt, then the stream.
pub fn encrypt_file_with_password(password: &str, r: &mut impl Read, w: &mut impl Write) -> anyhow::Result<()> {
  let salt: [u8; 16] = random_bytes();
  let key = derive_key(password, &salt)?;
  w.write_all(FILE_MAGIC)?;
  w.write_all(&[FILE_VERSION])?;
  w.write_all(&salt)?;
  encrypt_stream(&key, r, w)?;
  Ok(())
}

/// After the magic was read and matched.
pub fn decrypt_file_with_password(password: &str, r: &mut impl Read, w: &mut impl Write) -> anyhow::Result<()> {
  let mut head = [0u8; 17];
  if read_full(r, &mut head)? != 17 {
    anyhow::bail!("encrypted file is too short");
  }
  if head[0] != FILE_VERSION {
    anyhow::bail!("encrypted with a newer version of the app");
  }
  let key = derive_key(password, &head[1..])?;
  decrypt_stream(&key, r, w)?;
  Ok(())
}

pub fn is_encrypted_file(path: &std::path::Path) -> io::Result<bool> {
  let mut f = std::fs::File::open(path)?;
  let mut magic = [0u8; 8];
  Ok(read_full(&mut f, &mut magic)? == 8 && &magic == FILE_MAGIC)
}

/* ------------------------------------------------------------ TOTP */

#[derive(Debug, Clone, PartialEq)]
pub struct TotpSpec {
  pub secret: String,
  pub label: String,
  pub issuer: String,
  pub algorithm: String,
  pub digits: u32,
  pub period: u32,
}

fn clean_secret(s: &str) -> String {
  s.chars().filter(|c| !c.is_whitespace() && *c != '-' && *c != '=').collect::<String>().to_ascii_uppercase()
}

pub fn decode_secret(s: &str) -> anyhow::Result<Vec<u8>> {
  let clean = clean_secret(s);
  if clean.is_empty() {
    anyhow::bail!("the secret is empty");
  }
  BASE32_NOPAD.decode(clean.as_bytes()).map_err(|_| anyhow::anyhow!("the secret is not valid base32"))
}

/// A base32 secret or an otpauth://totp/ link, as authenticator apps export.
pub fn parse_totp(input: &str, label: &str) -> anyhow::Result<TotpSpec> {
  let input = input.trim();
  let mut spec = TotpSpec {
    secret: String::new(),
    label: label.trim().to_string(),
    issuer: String::new(),
    algorithm: "SHA1".into(),
    digits: 6,
    period: 30,
  };
  if input.to_ascii_lowercase().starts_with("otpauth://") {
    let url = url::Url::parse(input).map_err(|_| anyhow::anyhow!("not a valid otpauth link"))?;
    if url.host_str() != Some("totp") {
      anyhow::bail!("only time-based codes (totp) are supported");
    }
    let path = percent_decode(url.path().trim_start_matches('/'));
    let (issuer_in_label, account) = match path.split_once(':') {
      Some((i, a)) => (i.trim().to_string(), a.trim().to_string()),
      None => (String::new(), path.trim().to_string()),
    };
    if spec.label.is_empty() {
      spec.label = account;
    }
    spec.issuer = issuer_in_label;
    for (k, v) in url.query_pairs() {
      match k.to_ascii_lowercase().as_str() {
        "secret" => spec.secret = clean_secret(&v),
        "issuer" => spec.issuer = v.trim().to_string(),
        "algorithm" => spec.algorithm = v.to_ascii_uppercase(),
        "digits" => spec.digits = v.parse().unwrap_or(6),
        "period" => spec.period = v.parse().unwrap_or(30),
        _ => {}
      }
    }
  } else {
    spec.secret = clean_secret(input);
  }
  decode_secret(&spec.secret)?;
  if !matches!(spec.algorithm.as_str(), "SHA1" | "SHA256" | "SHA512") {
    anyhow::bail!("unsupported algorithm {}", spec.algorithm);
  }
  if !(6..=8).contains(&spec.digits) {
    anyhow::bail!("codes must have 6 to 8 digits");
  }
  if !(10..=300).contains(&spec.period) {
    anyhow::bail!("the period must be 10 to 300 seconds");
  }
  if spec.label.is_empty() {
    spec.label = if spec.issuer.is_empty() { "2FA".into() } else { spec.issuer.clone() };
  }
  Ok(spec)
}

fn percent_decode(s: &str) -> String {
  url::form_urlencoded::parse(format!("x={}", s.replace('+', "%2B")).as_bytes())
    .next()
    .map(|(_, v)| v.into_owned())
    .unwrap_or_else(|| s.to_string())
}

fn hotp(key: &[u8], algorithm: &str, counter: u64, digits: u32) -> String {
  let msg = counter.to_be_bytes();
  let digest: Vec<u8> = match algorithm {
    "SHA256" => {
      let mut m = <Hmac<sha2::Sha256> as Mac>::new_from_slice(key).expect("any key size");
      m.update(&msg);
      m.finalize().into_bytes().to_vec()
    }
    "SHA512" => {
      let mut m = <Hmac<sha2::Sha512> as Mac>::new_from_slice(key).expect("any key size");
      m.update(&msg);
      m.finalize().into_bytes().to_vec()
    }
    _ => {
      let mut m = <Hmac<sha1::Sha1> as Mac>::new_from_slice(key).expect("any key size");
      m.update(&msg);
      m.finalize().into_bytes().to_vec()
    }
  };
  let offset = (digest[digest.len() - 1] & 0x0f) as usize;
  let bin = (u32::from(digest[offset] & 0x7f) << 24)
    | (u32::from(digest[offset + 1]) << 16)
    | (u32::from(digest[offset + 2]) << 8)
    | u32::from(digest[offset + 3]);
  let code = bin % 10u32.pow(digits);
  format!("{code:0width$}", width = digits as usize)
}

/// The code at `unix_secs` and the seconds it stays valid.
pub fn totp_code(secret: &str, algorithm: &str, digits: u32, period: u32, unix_secs: u64) -> anyhow::Result<(String, u32)> {
  let key = Zeroizing::new(decode_secret(secret)?);
  let period = period.max(1) as u64;
  let code = hotp(&key, algorithm, unix_secs / period, digits);
  Ok((code, (period - unix_secs % period) as u32))
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn rfc6238_vectors() {
    // RFC 6238 appendix B, ASCII "12345678901234567890" etc. as base32.
    let sha1 = BASE32_NOPAD.encode(b"12345678901234567890");
    let sha256 = BASE32_NOPAD.encode(b"12345678901234567890123456789012");
    let sha512 = BASE32_NOPAD.encode(b"1234567890123456789012345678901234567890123456789012345678901234");
    assert_eq!(totp_code(&sha1, "SHA1", 8, 30, 59).unwrap().0, "94287082");
    assert_eq!(totp_code(&sha256, "SHA256", 8, 30, 59).unwrap().0, "46119246");
    assert_eq!(totp_code(&sha512, "SHA512", 8, 30, 59).unwrap().0, "90693936");
    assert_eq!(totp_code(&sha1, "SHA1", 8, 30, 1111111109).unwrap().0, "07081804");
    assert_eq!(totp_code(&sha1, "SHA1", 6, 30, 59).unwrap(), ("287082".to_string(), 1));
  }

  #[test]
  fn parses_otpauth_links() {
    let s = parse_totp("otpauth://totp/ACME%20Co:john@example.com?secret=JBSWY3DPEHPK3PXP&issuer=ACME%20Co&digits=8&period=60&algorithm=sha256", "").unwrap();
    assert_eq!(s.label, "john@example.com");
    assert_eq!(s.issuer, "ACME Co");
    assert_eq!((s.digits, s.period, s.algorithm.as_str()), (8, 60, "SHA256"));
    let plain = parse_totp(" jbsw y3dp ehpk 3pxp ", "Mail").unwrap();
    assert_eq!((plain.secret.as_str(), plain.label.as_str()), ("JBSWY3DPEHPK3PXP", "Mail"));
    assert!(parse_totp("not base32 !!", "").is_err());
    assert!(parse_totp("otpauth://hotp/x?secret=JBSWY3DPEHPK3PXP", "").is_err());
  }

  #[test]
  fn lock_and_values_round_trip() {
    let (salt, check, key) = new_lock("correct horse").unwrap();
    assert!(unlock("wrong", &salt, &check).unwrap().is_none());
    let again = unlock("correct horse", &salt, &check).unwrap().unwrap();
    assert_eq!(*again, *key);
    let sealed = seal(&key, b"secret");
    assert_eq!(open(&again, &sealed).unwrap().as_slice(), b"secret");
    let mut bad = sealed.clone();
    *bad.last_mut().unwrap() ^= 1;
    assert!(open(&key, &bad).is_err());
  }

  #[test]
  fn streams_round_trip_and_detect_truncation() {
    let key: SecretKey = Zeroizing::new(random_bytes());
    for size in [0usize, 5, CHUNK, CHUNK + 1, 2 * CHUNK + 77] {
      let data: Vec<u8> = (0..size).map(|i| (i * 31 % 251) as u8).collect();
      let mut enc = Vec::new();
      encrypt_stream(&key, &mut data.as_slice(), &mut enc).unwrap();
      let mut dec = Vec::new();
      decrypt_stream(&key, &mut enc.as_slice(), &mut dec).unwrap();
      assert_eq!(dec, data, "size {size}");
      if size > CHUNK {
        // Dropping the last chunk must fail, not yield a shorter file.
        let cut = STREAM_NONCE + CHUNK + TAG;
        assert!(decrypt_stream(&key, &mut &enc[..cut], &mut Vec::new()).is_err());
      }
    }
    let mut enc = Vec::new();
    encrypt_file_with_password("pw", &mut &b"hello"[..], &mut enc).unwrap();
    assert_eq!(&enc[..8], FILE_MAGIC);
    let mut out = Vec::new();
    assert!(decrypt_file_with_password("nope", &mut &enc[8..], &mut out).is_err());
    let mut out = Vec::new();
    decrypt_file_with_password("pw", &mut &enc[8..], &mut out).unwrap();
    assert_eq!(out, b"hello");
  }
}

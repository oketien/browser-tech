/**
 * Firefox's key database (key4.db, NSS's SQLite format) and its "secret
 * decoder ring" (SDR), which encrypts the usernames and passwords in
 * logins.json: read for an import from Firefox, written for a Camoucat
 * profile that receives saved passwords.
 *
 * Only a database without a primary password is opened: the key material is
 * then protected by an empty password, which is what NSS itself does for
 * every new profile. With a primary password set, the logins cannot be read
 * without asking the person for it, and are reported as such.
 *
 * Layout (NSS softoken, sdb.c / sftkpwd.c):
 * - metaData 'password': the global salt and "password-check" encrypted with
 *   the password-derived key (PBES2: PBKDF2-HMAC-SHA256, AES-256-CBC).
 * - nssPrivate: one row per object, a column per PKCS#11 attribute (a<hex
 *   type>); the SDR key is a CKO_SECRET_KEY, CKK_DES3, CKA_ID f8…01, its
 *   CKA_VALUE (a11) encrypted like the password check.
 * - metaData 'sig_key_<object>_<attribute>': an HMAC (PBMAC1) of each
 *   encrypted attribute's plain value, which NSS checks when it reads it.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, pbkdf2Sync, randomBytes, randomInt } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

/* ------------------------------------------------------------ DER */

interface Der {
  tag: number;
  body: Buffer;
  end: number;
  kids: Der[];
}

function readDer(buf: Buffer, off = 0): Der {
  if (off + 2 > buf.length) throw new Error("truncated DER");
  const tag = buf[off];
  let len = buf[off + 1];
  let head = 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n > 4) throw new Error("bad DER length");
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[off + 2 + i];
    head += n;
  }
  const end = off + head + len;
  if (end > buf.length) throw new Error("truncated DER");
  const body = buf.subarray(off + head, end);
  const kids: Der[] = [];
  if (tag === 0x30) {
    for (let o = 0; o < body.length; ) {
      const k = readDer(body, o);
      kids.push(k);
      o = k.end;
    }
  }
  return { tag, body, end, kids };
}

function der(tag: number, body: Buffer): Buffer {
  const n = body.length;
  const len = n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]);
  return Buffer.concat([Buffer.from([tag]), len, body]);
}

const seq = (...parts: Buffer[]) => der(0x30, Buffer.concat(parts));
const octets = (b: Buffer) => der(0x04, b);
const int = (n: number) => der(0x02, n < 0x80 ? Buffer.from([n]) : Buffer.from([n >> 8, n & 0xff]));
const oid = (hex: string) => der(0x06, Buffer.from(hex, "hex"));
const intOf = (d: Der) => d.body.reduce((n, b) => n * 256 + b, 0);

const OID = {
  pbes2: "2a864886f70d01050d",
  pbkdf2: "2a864886f70d01050c",
  pbmac1: "2a864886f70d01050e",
  hmacSha256: "2a864886f70d0209",
  des3cbc: "2a864886f70d0307",
  /** pbeWithSha1AndTripleDES-CBC: key databases written before NSS 3.38 (Firefox 58-71). */
  pbeSha1Des3: "2a864886f70d010c050103",
} as const;
/** aes256-CBC, 2.16.840.1.101.3.4.1.42. */
const AES256CBC = "60864801650304012a";

/* ------------------------------------------------------------ password-based encryption */

/** NSS's key from the database password: SHA-1(global salt ‖ password). */
function passKey(globalSalt: Buffer, password: string): Buffer {
  return createHash("sha1").update(globalSalt).update(password, "utf8").digest();
}

/** Decrypts an NSS password-based encryption (PBES2/AES, or the older SHA-1/3DES one). */
function pbeDecrypt(blob: Buffer, key: Buffer): Buffer {
  const top = readDer(blob);
  const [algo, cipherText] = top.kids;
  const algOid = algo.kids[0].body.toString("hex");
  if (algOid === OID.pbes2) {
    const [kdf, enc] = algo.kids[1].kids;
    const [salt, iter, keyLen] = kdf.kids[1].kids;
    if (enc.kids[0].body.toString("hex") !== AES256CBC) throw new Error("unsupported cipher in the key database");
    const k = pbkdf2Sync(key, salt.body, intOf(iter), intOf(keyLen), "sha256");
    // NSS hands the IV's whole DER encoding (04 0e + 14 bytes) to AES as the 16-byte IV.
    const ivDer = enc.kids[1];
    const iv = Buffer.concat([Buffer.from([0x04, ivDer.body.length]), ivDer.body]);
    const d = createDecipheriv("aes-256-cbc", k, iv);
    return Buffer.concat([d.update(cipherText.body), d.final()]);
  }
  if (algOid === OID.pbeSha1Des3) {
    const [entrySalt] = algo.kids[1].kids;
    const es = entrySalt.body;
    const chp = createHash("sha1").update(key).update(es).digest();
    const pes = Buffer.concat([es, Buffer.alloc(Math.max(0, 20 - es.length))]);
    const tk = createHmac("sha1", chp).update(pes).digest();
    const k1 = createHmac("sha1", chp).update(Buffer.concat([pes, es])).digest();
    const k2 = createHmac("sha1", chp).update(Buffer.concat([tk, es])).digest();
    const k = Buffer.concat([k1, k2]);
    const d = createDecipheriv("des-ede3-cbc", k.subarray(0, 24), k.subarray(k.length - 8));
    return Buffer.concat([d.update(cipherText.body), d.final()]);
  }
  throw new Error("unsupported encryption in the key database");
}

function kdfParams(salt: Buffer): Buffer {
  return seq(oid(OID.pbkdf2), seq(octets(salt), int(1), int(32), seq(oid(OID.hmacSha256))));
}

/** Encrypts as NSS does with an empty password: PBES2, one PBKDF2 round, AES-256-CBC. */
export function pbeEncrypt(plain: Buffer, key: Buffer): Buffer {
  const salt = randomBytes(32);
  const iv14 = randomBytes(14);
  const k = pbkdf2Sync(key, salt, 1, 32, "sha256");
  const c = createCipheriv("aes-256-cbc", k, Buffer.concat([Buffer.from([0x04, 0x0e]), iv14]));
  const body = Buffer.concat([c.update(plain), c.final()]);
  return seq(seq(oid(OID.pbes2), seq(kdfParams(salt), seq(oid(AES256CBC), octets(iv14)))), octets(body));
}

/** The signature NSS keeps for an encrypted attribute: HMAC-SHA256 (PBMAC1) of its type and plain value. */
function attributeSignature(plain: Buffer, type: number, key: Buffer): Buffer {
  const salt = randomBytes(32);
  const k = pbkdf2Sync(key, salt, 1, 32, "sha256");
  const head = Buffer.alloc(8);
  head.writeUInt32BE(type, 4);
  const mac = createHmac("sha256", k).update(head).update(plain).digest();
  return seq(seq(oid(OID.pbmac1), seq(kdfParams(salt), seq(oid(OID.hmacSha256)))), octets(mac));
}

/* ------------------------------------------------------------ the key database */

/** The SDR key's CKA_ID (pk11sdr.c's default key id). */
export const SDR_KEY_ID = Buffer.from("f8000000000000000000000000000001", "hex");
const CKO_SECRET_KEY = Buffer.from("00000004", "hex");
const CKK_DES3 = Buffer.from("00000015", "hex");
/** NSS's marker for an attribute that is present but empty. */
const EMPTY = Buffer.from("a5005a", "hex");
const CKA_VALUE = 0x11;

/** The schema NSS 3.x creates for key4.db (sdb.c), so NSS finds every column it asks for. */
const SCHEMA = `CREATE TABLE nssPrivate (id PRIMARY KEY UNIQUE ON CONFLICT ABORT, a0, a1, a2, a3, a4, a10, a11, a12, a80, a81, a82, a83, a84, a85, a86, a87, a88, a89, a8a, a8b, a8c, a90, a100, a101, a102, a103, a104, a105, a106, a107, a108, a109, a10a, a10b, a10c, a110, a111, a120, a121, a122, a123, a124, a125, a126, a127, a128, a129, a130, a131, a132, a133, a134, a160, a161, a162, a163, a164, a165, a166, a170, a171, a172, a180, a181, a200, a201, a202, a210, a40000211, a40000212, a40000213, a220, a221, a222, a223, a224, a225, a226, a227, a22e, a22f, a22a, a22b, a22c, a22d, a250, a251, a252, a300, a301, a302, a400, a401, a402, a403, a404, a405, a406, a480, a481, a482, a500, a501, a502, a503, a601, a602, a603, a604, a605, a606, a607, a608, a609, a60a, a60b, a60c, a60d, a60e, a60f, a610, a611, a612, a617, a618, a619, a61a, a61b, a61c, a61d, a61e, a61f, a620, a621, a622, a623, a624, a625, a626, a627, a629, a628, a62a, a62b, a62c, a62d, a62e, a62f, a630, a631, a632, a633, a634, a635, a636, a637, a80000001, ace534351, ace534352, ace534353, ace534354, ace534355, ace534356, ace534357, ace534358, ace534364, ace534365, ace534366, ace534367, ace534368, ace534369, ace534373, ace534374, ace536351, ace536352, ace536353, ace536354, ace536355, ace536356, ace536357, ace536358, ace536359, ace53635a, ace53635b, ace53635c, ace53635d, ace53635e, ace53635f, ace536360, ace5363b4, ace5363b5, ad5a0db00);
CREATE INDEX issuer ON nssPrivate (a81);
CREATE INDEX subject ON nssPrivate (a101);
CREATE INDEX label ON nssPrivate (a3);
CREATE INDEX ckaid ON nssPrivate (a102);
CREATE TABLE metaData (id PRIMARY KEY UNIQUE ON CONFLICT REPLACE, item1, item2);`;

export class PrimaryPasswordError extends Error {
  constructor() {
    super("the key database is protected by a primary password");
  }
}

export interface KeyDb {
  /** The key the database's secrets are encrypted with (from the empty password). */
  key: Buffer;
  /** Secret keys by CKA_ID (hex), decrypted. */
  keys: Map<string, Buffer>;
}

function blob(v: unknown): Buffer | null {
  return v instanceof Uint8Array ? Buffer.from(v) : null;
}

/** Opens key4.db with the empty password; throws PrimaryPasswordError when one is set. */
export function openKeyDb(file: string): KeyDb {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare("SELECT item1, item2 FROM metaData WHERE id = 'password'").get() as Record<string, unknown> | undefined;
    const salt = blob(row?.item1);
    const check = blob(row?.item2);
    if (!salt || !check) throw new Error("the key database has no password entry");
    const key = passKey(salt, "");
    let ok = false;
    try {
      ok = pbeDecrypt(check, key).subarray(0, 14).toString("latin1") === "password-check";
    } catch {
      ok = false;
    }
    if (!ok) throw new PrimaryPasswordError();
    const keys = new Map<string, Buffer>();
    for (const r of db.prepare("SELECT a11, a102 FROM nssPrivate WHERE a11 IS NOT NULL").all() as Record<string, unknown>[]) {
      const value = blob(r.a11);
      const id = blob(r.a102);
      if (!value || !id) continue;
      try {
        keys.set(id.toString("hex"), pbeDecrypt(value, key));
      } catch {
        /* a key this reader does not know: not the SDR one */
      }
    }
    return { key, keys };
  } finally {
    db.close();
  }
}

/**
 * The SDR key of a profile's key4.db, made (with the database itself, when
 * there is none yet) as NSS makes it, so the browser decrypts what is
 * encrypted with it. Throws PrimaryPasswordError for a protected database.
 */
export function ensureSdrKey(profileDir: string): Buffer {
  fs.mkdirSync(profileDir, { recursive: true });
  const file = path.join(profileDir, "key4.db");
  const fresh = !fs.existsSync(file);
  if (!fresh) {
    const existing = openKeyDb(file).keys.get(SDR_KEY_ID.toString("hex"));
    if (existing?.length === 24) return existing;
  }
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 3000");
    let key: Buffer;
    if (fresh) {
      // NSS's own page size; the file is otherwise an ordinary SQLite database.
      db.exec("PRAGMA page_size = 32768");
      db.exec(SCHEMA);
      const salt = randomBytes(20);
      key = passKey(salt, "");
      const check = pbeEncrypt(Buffer.from("password-check", "latin1"), key);
      db.prepare("INSERT INTO metaData (id, item1, item2) VALUES ('password', ?, ?)").run(salt, check);
    } else {
      key = openKeyDb(file).key;
    }
    const value = randomBytes(24);
    // The odd parity DES keys carry is not checked by NSS's 3DES; set it anyway, as a generated key has it.
    for (let i = 0; i < value.length; i++) {
      let b = value[i] & 0xfe;
      let ones = 0;
      for (let x = b; x; x >>= 1) ones += x & 1;
      if (ones % 2 === 0) b |= 1;
      value[i] = b;
    }
    const id = randomInt(1, 0x3fffffff);
    const one = Buffer.from([1]);
    const zero = Buffer.from([0]);
    // The attributes NSS stores for the SDR key it generates (PK11_GenDES3TokenKey), same values.
    const attrs: Record<string, Buffer> = {
      a0: CKO_SECRET_KEY,
      a1: one, // CKA_TOKEN
      a2: one, // CKA_PRIVATE
      a3: EMPTY, // CKA_LABEL
      a11: pbeEncrypt(value, key), // CKA_VALUE
      a100: CKK_DES3, // CKA_KEY_TYPE
      a102: SDR_KEY_ID, // CKA_ID
      a103: zero, // CKA_SENSITIVE
      a104: one, // CKA_ENCRYPT
      a105: one, // CKA_DECRYPT
      a106: one, // CKA_WRAP
      a107: one, // CKA_UNWRAP
      a108: one, // CKA_SIGN
      a10a: zero, // CKA_VERIFY
      a110: EMPTY, // CKA_START_DATE
      a111: EMPTY, // CKA_END_DATE
      a162: one, // CKA_EXTRACTABLE
      a163: zero, // CKA_LOCAL
      a164: zero, // CKA_NEVER_EXTRACTABLE
      a165: one, // CKA_ALWAYS_SENSITIVE
      a170: one, // CKA_MODIFIABLE
    };
    const cols = Object.keys(attrs);
    db.exec("BEGIN IMMEDIATE");
    try {
      // A key with this id whose value this reader could not use: replaced.
      db.prepare("DELETE FROM nssPrivate WHERE a102 = ? AND a0 = ?").run(SDR_KEY_ID, CKO_SECRET_KEY);
      db.prepare(`INSERT INTO nssPrivate (id, ${cols.join(", ")}) VALUES (?, ${cols.map(() => "?").join(", ")})`).run(id, ...cols.map((c) => attrs[c]));
      const sigId = `sig_key_${id.toString(16).padStart(8, "0")}_${CKA_VALUE.toString(16).padStart(8, "0")}`;
      db.prepare("INSERT INTO metaData (id, item1) VALUES (?, ?)").run(sigId, attributeSignature(value, CKA_VALUE, key));
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    return value;
  } finally {
    db.close();
  }
}

/* ------------------------------------------------------------ the secret decoder ring */

/** Decrypts a logins.json value (base64 SDR: key id, 3DES-CBC or AES-256-CBC). */
export function sdrDecrypt(b64: string, keys: Map<string, Buffer>): string {
  const top = readDer(Buffer.from(b64, "base64"));
  const [keyId, algo, cipherText] = top.kids;
  const key = keys.get(keyId.body.toString("hex"));
  if (!key) throw new Error("the key this login was encrypted with is not in key4.db");
  const algOid = algo.kids[0].body.toString("hex");
  const iv = algo.kids[1].body;
  const cipher = algOid === OID.des3cbc ? "des-ede3-cbc" : algOid === AES256CBC ? "aes-256-cbc" : null;
  if (!cipher) throw new Error("unsupported login encryption");
  const d = createDecipheriv(cipher, key.subarray(0, cipher === "des-ede3-cbc" ? 24 : 32), iv);
  return Buffer.concat([d.update(cipherText.body), d.final()]).toString("utf8");
}

/** Encrypts a value for logins.json with the SDR key, as PK11SDR_Encrypt does (3DES-CBC). */
export function sdrEncrypt(text: string, key: Buffer): string {
  const iv = randomBytes(8);
  const c = createCipheriv("des-ede3-cbc", key, iv);
  const body = Buffer.concat([c.update(Buffer.from(text, "utf8")), c.final()]);
  return seq(octets(SDR_KEY_ID), seq(oid(OID.des3cbc), octets(iv)), octets(body)).toString("base64");
}

/** A raw secret key from key4.db by its label (the Rust logins store's AES key), if any. */
export function keyByLabel(file: string, label: string): Buffer | null {
  const { key } = openKeyDb(file);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const r = db.prepare("SELECT a11 FROM nssPrivate WHERE a3 = ? AND a11 IS NOT NULL").get(Buffer.from(label, "utf8")) as Record<string, unknown> | undefined;
    const value = blob(r?.a11);
    return value ? pbeDecrypt(value, key) : null;
  } finally {
    db.close();
  }
}

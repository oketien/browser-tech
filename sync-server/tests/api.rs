//! The whole API, in process, on a temporary data folder.

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use axum::Router;
use camou_sync::{router, Config, State};
use data_encoding::BASE64;
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

struct T {
  app: Router,
  state: camou_sync::AppState,
  _dir: tempfile::TempDir,
}

fn b(n: usize, fill: u8) -> String {
  BASE64.encode(&vec![fill; n])
}

fn blob_id(n: u8) -> String {
  format!("{:02x}", n).repeat(32)
}

impl T {
  fn new() -> Self {
    let dir = tempfile::tempdir().unwrap();
    let cfg = Config { data_dir: dir.path().to_path_buf(), keep_versions: 2, keep_days: 0, ..Config::default() };
    let state = State::open(cfg).unwrap();
    Self { app: router(state.clone()), state, _dir: dir }
  }

  async fn raw(&self, method: Method, path: &str, token: Option<&str>, body: Option<Vec<u8>>, json: bool) -> (StatusCode, Vec<u8>) {
    let mut req = Request::builder().method(method).uri(format!("/api/v1{path}"));
    if let Some(t) = token {
      req = req.header("authorization", format!("Bearer {t}"));
    }
    if json {
      req = req.header("content-type", "application/json");
    }
    let res = self.app.clone().oneshot(req.body(body.map(Body::from).unwrap_or_else(Body::empty)).unwrap()).await.unwrap();
    let status = res.status();
    (status, res.into_body().collect().await.unwrap().to_bytes().to_vec())
  }

  async fn call(&self, method: Method, path: &str, token: Option<&str>, body: Option<Value>) -> (StatusCode, Value) {
    let (s, bytes) = self.raw(method, path, token, body.map(|b| b.to_string().into_bytes()), true).await;
    (s, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
  }

  async fn register(&self, email: &str, invite: &str) -> (StatusCode, Value) {
    self
      .call(
        Method::POST,
        "/register",
        None,
        Some(json!({
          "email": email, "name": "", "authKey": b(32, 1), "salt": b(16, 2), "kdf": { "alg": "argon2id", "m": 65536, "t": 3, "p": 1 },
          "privateKey": b(72, 3), "publicKey": b(32, 4), "recoveryAuth": b(32, 5), "recoveryKey": b(72, 6), "spaceKey": b(80, 7),
          "invite": invite, "device": { "name": "Laptop", "os": "linux" },
        })),
      )
      .await
  }
}

#[tokio::test]
async fn accounts_and_devices() {
  let t = T::new();
  let (_, info) = t.call(Method::GET, "/info", None, None).await;
  assert_eq!(info["firstUser"], true);

  let (s, me) = t.register("Boss@Example.com", "").await;
  assert_eq!(s, StatusCode::OK, "{me}");
  assert_eq!(me["user"]["isAdmin"], true);
  assert_eq!(me["user"]["email"], "boss@example.com");
  let boss = me["token"].as_str().unwrap().to_string();

  // Sign-up now needs an invite.
  let (s, e) = t.register("two@example.com", "").await;
  assert_eq!((s, e["error"]["code"].as_str()), (StatusCode::FORBIDDEN, Some("invite_required")));
  let (_, inv) = t.call(Method::POST, "/admin/invites", Some(&boss), Some(json!({ "note": "for two" }))).await;
  let code = inv["code"].as_str().unwrap().to_string();
  assert!(code.len() == 18 && code.starts_with("inv-") && code.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-'), "{code}");
  // Typed in capitals with spaces around: still the same code.
  let (s, two) = t.register("two@example.com", &format!(" {} ", code.to_uppercase())).await;
  assert_eq!(s, StatusCode::OK, "{two}");
  assert_eq!(two["user"]["isAdmin"], false);
  let (s, e) = t.register("three@example.com", &code).await;
  assert_eq!((s, e["error"]["code"].as_str()), (StatusCode::FORBIDDEN, Some("invite_invalid")), "used invite");
  let two_token = two["token"].as_str().unwrap().to_string();
  let (s, _) = t.call(Method::GET, "/admin/users", Some(&two_token), None).await;
  assert_eq!(s, StatusCode::FORBIDDEN);

  // Prelogin: the real salt for an account, a stable made-up one otherwise.
  let (_, p) = t.call(Method::POST, "/prelogin", None, Some(json!({ "email": "BOSS@example.com" }))).await;
  assert_eq!(p["salt"], b(16, 2));
  let (_, f1) = t.call(Method::POST, "/prelogin", None, Some(json!({ "email": "nobody@example.com" }))).await;
  let (_, f2) = t.call(Method::POST, "/prelogin", None, Some(json!({ "email": "nobody@example.com" }))).await;
  assert_eq!(f1["salt"], f2["salt"]);
  assert_eq!(f1["kdf"]["alg"], "argon2id");

  // Login.
  let (s, e) = t.call(Method::POST, "/login", None, Some(json!({ "email": "boss@example.com", "authKey": b(32, 9) }))).await;
  assert_eq!((s, e["error"]["code"].as_str()), (StatusCode::UNAUTHORIZED, Some("wrong_login")));
  let (s, e) = t.call(Method::POST, "/login", None, Some(json!({ "email": "nobody@example.com", "authKey": b(32, 9) }))).await;
  assert_eq!((s, e["error"]["code"].as_str()), (StatusCode::UNAUTHORIZED, Some("wrong_login")));
  let (s, l) = t.call(Method::POST, "/login", None, Some(json!({ "email": "boss@example.com", "authKey": b(32, 1), "device": { "name": "Desk" } }))).await;
  assert_eq!(s, StatusCode::OK, "{l}");
  assert_eq!(l["keys"]["privateKey"], b(72, 3));
  let desk = l["token"].as_str().unwrap().to_string();
  let (_, d) = t.call(Method::GET, "/devices", Some(&desk), None).await;
  let list = d["devices"].as_array().unwrap();
  assert_eq!(list.len(), 2);
  let laptop = list.iter().find(|x| x["name"] == "Laptop").unwrap()["id"].as_str().unwrap().to_string();
  assert_eq!(t.call(Method::DELETE, &format!("/devices/{laptop}"), Some(&desk), None).await.0, StatusCode::OK);
  assert_eq!(t.call(Method::GET, "/account", Some(&boss), None).await.0, StatusCode::UNAUTHORIZED, "signed out");

  // Device code: a new device waits, the signed-in one approves.
  let (_, st) = t.call(Method::POST, "/device/start", None, Some(json!({ "device": { "name": "New PC", "os": "windows" }, "publicKey": b(32, 8) }))).await;
  let device_code = st["deviceCode"].as_str().unwrap().to_string();
  let user_code = st["userCode"].as_str().unwrap().to_string();
  let (_, p) = t.call(Method::POST, "/device/poll", None, Some(json!({ "deviceCode": device_code }))).await;
  assert_eq!(p["status"], "pending");
  let typed = user_code.replace('-', "").to_lowercase();
  let (s, look) = t.call(Method::GET, &format!("/device/lookup?userCode={typed}"), Some(&desk), None).await;
  assert_eq!(s, StatusCode::OK, "{look}");
  assert_eq!((look["device"]["name"].as_str(), look["publicKey"].as_str()), (Some("New PC"), Some(b(32, 8).as_str())));
  assert_eq!(t.call(Method::POST, "/device/approve", Some(&desk), Some(json!({ "userCode": typed, "sealed": b(100, 1) }))).await.0, StatusCode::OK);
  let (_, p) = t.call(Method::POST, "/device/poll", None, Some(json!({ "deviceCode": device_code }))).await;
  assert_eq!(p["status"], "approved");
  assert_eq!(p["sealed"], b(100, 1));
  assert_eq!(p["user"]["email"], "boss@example.com");
  let new_pc = p["token"].as_str().unwrap().to_string();
  assert_eq!(t.call(Method::GET, "/account", Some(&new_pc), None).await.0, StatusCode::OK);
  let (s, _) = t.call(Method::POST, "/device/poll", None, Some(json!({ "deviceCode": device_code }))).await;
  assert_eq!(s, StatusCode::GONE, "a code signs in once");

  // A refused code.
  let (_, st) = t.call(Method::POST, "/device/start", None, Some(json!({ "publicKey": b(32, 8) }))).await;
  t.call(Method::POST, "/device/deny", Some(&desk), Some(json!({ "userCode": st["userCode"] }))).await;
  let (s, e) = t.call(Method::POST, "/device/poll", None, Some(json!({ "deviceCode": st["deviceCode"] }))).await;
  assert_eq!((s, e["error"]["code"].as_str()), (StatusCode::FORBIDDEN, Some("code_denied")));

  // Change the password; the old sign-in key stops working.
  let new = json!({ "authKey": b(32, 11), "salt": b(16, 12), "kdf": { "alg": "argon2id", "m": 65536, "t": 3, "p": 1 }, "privateKey": b(72, 13) });
  let (s, e) = t.call(Method::POST, "/account/password", Some(&desk), Some(json!({ "authKey": b(32, 9), "new": new }))).await;
  assert_eq!((s, e["error"]["code"].as_str()), (StatusCode::UNAUTHORIZED, Some("wrong_password")));
  let (s, _) = t.call(Method::POST, "/account/password", Some(&desk), Some(json!({ "authKey": b(32, 1), "new": new, "signOutOthers": true }))).await;
  assert_eq!(s, StatusCode::OK);
  assert_eq!(t.call(Method::GET, "/account", Some(&new_pc), None).await.0, StatusCode::UNAUTHORIZED);
  let (s, _) = t.call(Method::POST, "/login", None, Some(json!({ "email": "boss@example.com", "authKey": b(32, 11) }))).await;
  assert_eq!(s, StatusCode::OK);

  // Recovery code: read the key, then set a new password.
  let (s, r) = t.call(Method::POST, "/recover", None, Some(json!({ "email": "boss@example.com", "recoveryAuth": b(32, 5), "checkOnly": true }))).await;
  assert_eq!((s, r["recoveryKey"].as_str()), (StatusCode::OK, Some(b(72, 6).as_str())));
  let (s, _) = t.call(Method::POST, "/recover", None, Some(json!({ "email": "boss@example.com", "recoveryAuth": b(32, 6), "checkOnly": true }))).await;
  assert_eq!(s, StatusCode::UNAUTHORIZED);
  let new = json!({ "authKey": b(32, 21), "salt": b(16, 22), "kdf": { "alg": "argon2id", "m": 65536, "t": 3, "p": 1 }, "privateKey": b(72, 23) });
  let half = json!({ "email": "boss@example.com", "recoveryAuth": b(32, 5), "new": new, "newRecoveryAuth": b(32, 24) });
  assert_eq!(t.call(Method::POST, "/recover", None, Some(half)).await.0, StatusCode::BAD_REQUEST, "both parts of a new code");
  let full = json!({ "email": "boss@example.com", "recoveryAuth": b(32, 5), "new": new, "newRecoveryAuth": b(32, 24), "newRecoveryKey": b(72, 25) });
  let (s, r) = t.call(Method::POST, "/recover", None, Some(full)).await;
  assert_eq!(s, StatusCode::OK, "{r}");
  assert_eq!(r["keys"]["privateKey"], b(72, 23));
  assert_eq!(r["recoveryRotated"], true);
  assert_eq!(t.call(Method::GET, "/account", Some(&desk), None).await.0, StatusCode::UNAUTHORIZED, "everyone signed out");
  // The used code is gone; the new one opens the new key.
  let (s, _) = t.call(Method::POST, "/recover", None, Some(json!({ "email": "boss@example.com", "recoveryAuth": b(32, 5), "checkOnly": true }))).await;
  assert_eq!(s, StatusCode::UNAUTHORIZED);
  let (s, k) = t.call(Method::POST, "/recover", None, Some(json!({ "email": "boss@example.com", "recoveryAuth": b(32, 24), "checkOnly": true }))).await;
  assert_eq!((s, k["recoveryKey"].as_str()), (StatusCode::OK, Some(b(72, 25).as_str())));

  // Admin turns an account off.
  let boss = r["token"].as_str().unwrap().to_string();
  let two_id = two["user"]["id"].as_str().unwrap().to_string();
  t.call(Method::PATCH, &format!("/admin/users/{two_id}"), Some(&boss), Some(json!({ "disabled": true }))).await;
  let (s, e) = t.call(Method::POST, "/login", None, Some(json!({ "email": "two@example.com", "authKey": b(32, 1) }))).await;
  assert_eq!((s, e["error"]["code"].as_str()), (StatusCode::FORBIDDEN, Some("account_disabled")));
  let (_, u) = t.call(Method::GET, "/admin/users", Some(&boss), None).await;
  assert_eq!(u["users"].as_array().unwrap().len(), 2);
  t.call(Method::PATCH, "/admin/settings", Some(&boss), Some(json!({ "signup": "closed" }))).await;
  let (s, e) = t.register("four@example.com", "").await;
  assert_eq!((s, e["error"]["code"].as_str()), (StatusCode::FORBIDDEN, Some("signup_closed")));
}

#[tokio::test]
async fn objects_files_versions_and_locks() {
  let t = T::new();
  let (_, me) = t.register("a@example.com", "").await;
  let tok = me["token"].as_str().unwrap().to_string();
  let (_, sp) = t.call(Method::GET, "/spaces", Some(&tok), None).await;
  let space = sp["spaces"][0]["id"].as_str().unwrap().to_string();
  assert_eq!(sp["spaces"][0]["kind"], "personal");
  assert_eq!(sp["spaces"][0]["keys"][0]["wrapped"], b(80, 7));
  let base = format!("/spaces/{space}");

  // Create, then a stale write is a conflict that carries the current object.
  let (s, w) = t.call(Method::PUT, &format!("{base}/objects/proxy/p1"), Some(&tok), Some(json!({ "baseVersion": 0, "body": b(50, 1) }))).await;
  assert_eq!(s, StatusCode::OK, "{w}");
  assert_eq!(w["version"], 1);
  let (s, e) = t.call(Method::PUT, &format!("{base}/objects/proxy/p1"), Some(&tok), Some(json!({ "baseVersion": 0, "body": b(50, 2) }))).await;
  assert_eq!((s, e["error"]["code"].as_str()), (StatusCode::CONFLICT, Some("version_conflict")));
  assert_eq!(e["error"]["current"]["body"], b(50, 1));
  t.call(Method::PUT, &format!("{base}/objects/proxy/p1"), Some(&tok), Some(json!({ "baseVersion": 1, "body": b(50, 2) }))).await;
  t.call(Method::PUT, &format!("{base}/objects/proxy/p1"), Some(&tok), Some(json!({ "baseVersion": 2, "body": b(50, 3) }))).await;

  // Files: an object cannot name chunks that are not uploaded.
  let (s, e) = t
    .call(Method::PUT, &format!("{base}/objects/data/prof1"), Some(&tok), Some(json!({ "baseVersion": 0, "body": b(20, 1), "blobs": [blob_id(1), blob_id(2)] })))
    .await;
  assert_eq!((s, e["error"]["code"].as_str()), (StatusCode::CONFLICT, Some("missing_blobs")));
  let (_, m) = t.call(Method::POST, &format!("{base}/blobs/missing"), Some(&tok), Some(json!({ "ids": [blob_id(1), blob_id(2)] }))).await;
  assert_eq!(m["missing"].as_array().unwrap().len(), 2);
  for n in [1u8, 2] {
    let (s, _) = t.raw(Method::PUT, &format!("{base}/blobs/{}", blob_id(n)), Some(&tok), Some(vec![n; 1000]), false).await;
    assert_eq!(s, StatusCode::OK);
  }
  let (s, bytes) = t.raw(Method::GET, &format!("{base}/blobs/{}", blob_id(2)), Some(&tok), None, false).await;
  assert_eq!((s, bytes), (StatusCode::OK, vec![2u8; 1000]));
  let (s, _) = t
    .call(Method::PUT, &format!("{base}/objects/data/prof1"), Some(&tok), Some(json!({ "baseVersion": 0, "body": b(20, 1), "blobs": [blob_id(1), blob_id(2)] })))
    .await;
  assert_eq!(s, StatusCode::OK);

  // Changes, in pages.
  let (_, c) = t.call(Method::GET, &format!("{base}/changes?since=0&limit=1"), Some(&tok), None).await;
  assert_eq!((c["items"].as_array().unwrap().len(), c["more"].as_bool()), (1, Some(true)));
  let (_, c2) = t.call(Method::GET, &format!("{base}/changes?since={}", c["seq"]), Some(&tok), None).await;
  assert_eq!(c2["items"].as_array().unwrap().len(), 1);
  assert_eq!(c2["more"], false);
  assert_eq!(c2["items"][0]["kind"], "data");
  assert_eq!(c2["seq"], 4);

  // Restore point, delete, versions.
  let (_, snap) = t.call(Method::POST, &format!("{base}/snapshots"), Some(&tok), Some(json!({ "label": "before" }))).await;
  let (s, d) = t.call(Method::DELETE, &format!("{base}/objects/proxy/p1?baseVersion=3"), Some(&tok), None).await;
  assert_eq!((s, d["version"].as_i64()), (StatusCode::OK, Some(4)));
  let (_, o) = t.call(Method::GET, &format!("{base}/objects/proxy/p1"), Some(&tok), None).await;
  assert_eq!(o["deleted"], true);
  let (_, v) = t.call(Method::GET, &format!("{base}/objects/proxy/p1/versions"), Some(&tok), None).await;
  assert_eq!(v["versions"].as_array().unwrap().len(), 4);
  let (_, v2) = t.call(Method::GET, &format!("{base}/objects/proxy/p1/versions/2"), Some(&tok), None).await;
  assert_eq!(v2["body"], b(50, 2));
  let (_, sn) = t.call(Method::GET, &format!("{base}/snapshots/{}", snap["id"].as_str().unwrap()), Some(&tok), None).await;
  assert_eq!(sn["objects"]["proxy/p1"], 3);

  // Upkeep: keeps 2 versions plus the one the restore point names; drops
  // chunks nothing uses once they are old enough.
  t.state.db.now(|c| Ok(c.execute("UPDATE blobs SET created_at = 0", [])?)).unwrap();
  t.call(Method::PUT, &format!("{base}/objects/data/prof1"), Some(&tok), Some(json!({ "baseVersion": 1, "body": b(20, 2), "blobs": [blob_id(1)] }))).await;
  t.call(Method::PUT, &format!("{base}/objects/data/prof1"), Some(&tok), Some(json!({ "baseVersion": 2, "body": b(20, 3), "blobs": [blob_id(1)] }))).await;
  t.call(Method::PUT, &format!("{base}/objects/data/prof1"), Some(&tok), Some(json!({ "baseVersion": 3, "body": b(20, 4), "blobs": [blob_id(1)] }))).await;
  camou_sync::gc::run(&t.state).await.unwrap();
  let (_, v) = t.call(Method::GET, &format!("{base}/objects/proxy/p1/versions"), Some(&tok), None).await;
  let kept: Vec<i64> = v["versions"].as_array().unwrap().iter().map(|x| x["version"].as_i64().unwrap()).collect();
  assert_eq!(kept, vec![4, 3], "the newest two; 3 is also pinned");
  let (_, v) = t.call(Method::GET, &format!("{base}/objects/data/prof1/versions"), Some(&tok), None).await;
  let kept: Vec<i64> = v["versions"].as_array().unwrap().iter().map(|x| x["version"].as_i64().unwrap()).collect();
  assert_eq!(kept, vec![4, 3, 1], "version 1 is pinned by the restore point");
  let (_, m) = t.call(Method::POST, &format!("{base}/blobs/missing"), Some(&tok), Some(json!({ "ids": [blob_id(1), blob_id(2)] }))).await;
  assert_eq!(m["missing"].as_array().unwrap().len(), 0, "version 1 still uses chunk 2");
  t.call(Method::DELETE, &format!("{base}/snapshots/{}", snap["id"].as_str().unwrap()), Some(&tok), None).await;
  t.state.db.now(|c| Ok(c.execute("DELETE FROM snapshots", [])?)).unwrap();
  camou_sync::gc::run(&t.state).await.unwrap();
  let (_, m) = t.call(Method::POST, &format!("{base}/blobs/missing"), Some(&tok), Some(json!({ "ids": [blob_id(1), blob_id(2)] }))).await;
  assert_eq!(m["missing"], json!([blob_id(2)]));
  let (_, u) = t.call(Method::GET, &format!("{base}/usage"), Some(&tok), None).await;
  assert_eq!(u["fileChunks"], 1);

  // Locks: one device at a time; renew; release.
  let (_, l2) = t.call(Method::POST, "/login", None, Some(json!({ "email": "a@example.com", "authKey": b(32, 1), "device": { "name": "Second" } }))).await;
  let second = l2["token"].as_str().unwrap().to_string();
  let (s, l) = t.call(Method::POST, &format!("{base}/locks/prof1"), Some(&tok), Some(json!({}))).await;
  assert_eq!((s, l["lock"]["deviceName"].as_str()), (StatusCode::OK, Some("Laptop")));
  assert_eq!(t.call(Method::POST, &format!("{base}/locks/prof1"), Some(&tok), None).await.0, StatusCode::OK, "renew");
  let (s, e) = t.call(Method::POST, &format!("{base}/locks/prof1"), Some(&second), None).await;
  assert_eq!((s, e["error"]["code"].as_str()), (StatusCode::CONFLICT, Some("locked")));
  assert_eq!(e["error"]["holder"]["deviceName"], "Laptop");
  let (_, ls) = t.call(Method::GET, &format!("{base}/locks"), Some(&second), None).await;
  assert_eq!(ls["locks"].as_array().unwrap().len(), 1);
  t.call(Method::DELETE, &format!("{base}/locks/prof1"), Some(&tok), None).await;
  assert_eq!(t.call(Method::POST, &format!("{base}/locks/prof1"), Some(&second), None).await.0, StatusCode::OK);
  let (_, a) = t.call(Method::GET, &format!("{base}/activity"), Some(&tok), None).await;
  let actions: Vec<&str> = a["items"].as_array().unwrap().iter().map(|x| x["action"].as_str().unwrap()).collect();
  assert_eq!(&actions[..4], &["open", "close", "open", "update"]);

  // Another account cannot see this space.
  t.state.db.now(|c| Ok(camou_sync::db::meta_set(c, "signup", "open")?)).unwrap();
  let (_, other) = t.register("b@example.com", "").await;
  let (s, _) = t.call(Method::GET, &format!("{base}/changes"), other["token"].as_str(), None).await;
  assert_eq!(s, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn teams_roles_folders_and_keys() {
  let t = T::new();
  let (_, boss) = t.register("boss@example.com", "").await;
  t.state.db.now(|c| Ok(camou_sync::db::meta_set(c, "signup", "open")?)).unwrap();
  let (_, ann) = t.register("ann@example.com", "").await;
  let (_, bob) = t.register("bob@example.com", "").await;
  let (_, cat) = t.register("cat@example.com", "").await;
  let tok = |v: &Value| v["token"].as_str().unwrap().to_string();
  let uid = |v: &Value| v["user"]["id"].as_str().unwrap().to_string();
  let (boss_t, ann_t, bob_t, cat_t) = (tok(&boss), tok(&ann), tok(&bob), tok(&cat));

  // Create a team; it shows in the creator's spaces with their key.
  let (s, team) = t.call(Method::POST, "/teams", Some(&boss_t), Some(json!({ "name": "Shop", "wrapped": b(80, 9) }))).await;
  assert_eq!(s, StatusCode::OK, "{team}");
  let id = team["id"].as_str().unwrap().to_string();
  let (_, sp) = t.call(Method::GET, "/spaces", Some(&boss_t), None).await;
  let mine = sp["spaces"].as_array().unwrap().iter().find(|x| x["id"] == json!(id)).cloned().unwrap();
  assert_eq!((mine["kind"].as_str(), mine["role"].as_str(), mine["keys"][0]["wrapped"].as_str()), (Some("team"), Some("owner"), Some(b(80, 9).as_str())));

  // Find people by email; add them with roles and folders.
  let (s, found) = t.call(Method::GET, "/users/lookup?email=ANN@example.com", Some(&boss_t), None).await;
  assert_eq!((s, found["id"].as_str()), (StatusCode::OK, Some(uid(&ann).as_str())));
  let (s, e) = t.call(Method::GET, "/users/lookup?email=nobody@example.com", Some(&boss_t), None).await;
  assert_eq!((s, e["error"]["code"].as_str()), (StatusCode::NOT_FOUND, Some("no_account")));
  let members = format!("/teams/{id}/members");
  let add = |user: String, role: &str, folders: Value| json!({ "userId": user, "role": role, "folders": folders, "keys": [{ "version": 1, "wrapped": b(80, 10) }] });
  let (s, e) = t.call(Method::POST, &members, Some(&boss_t), Some(json!({ "userId": uid(&ann), "role": "admin", "keys": [] }))).await;
  assert_eq!(s, StatusCode::BAD_REQUEST, "the key is needed: {e}");
  assert_eq!(t.call(Method::POST, &members, Some(&boss_t), Some(add(uid(&ann), "admin", json!([])))).await.0, StatusCode::OK);
  assert_eq!(t.call(Method::POST, &members, Some(&ann_t), Some(add(uid(&bob), "member", json!(["f1"])))).await.0, StatusCode::OK);
  let (s, e) = t.call(Method::POST, &members, Some(&ann_t), Some(add(uid(&cat), "admin", json!([])))).await;
  assert_eq!((s, e["error"]["code"].as_str()), (StatusCode::FORBIDDEN, Some("forbidden")), "admins do not make admins");
  assert_eq!(t.call(Method::POST, &members, Some(&ann_t), Some(add(uid(&cat), "viewer", json!(["f1"])))).await.0, StatusCode::OK);
  let (s, e) = t.call(Method::POST, &members, Some(&ann_t), Some(add(uid(&cat), "viewer", json!([])))).await;
  assert_eq!((s, e["error"]["code"].as_str()), (StatusCode::CONFLICT, Some("already_member")));
  let (_, list) = t.call(Method::GET, &members, Some(&cat_t), None).await;
  let roles: Vec<&str> = list["members"].as_array().unwrap().iter().map(|m| m["role"].as_str().unwrap()).collect();
  assert_eq!(roles, vec!["owner", "admin", "member", "viewer"]);
  assert_eq!(list["team"]["role"], "viewer");

  // What each role may write: folders limit members and viewers.
  let base = format!("/spaces/{id}");
  let put = |folder: &str, v: i64| json!({ "baseVersion": v, "body": b(40, 1), "folder": folder });
  assert_eq!(t.call(Method::PUT, &format!("{base}/objects/group/f1"), Some(&ann_t), Some(put("f1", 0))).await.0, StatusCode::OK);
  assert_eq!(t.call(Method::PUT, &format!("{base}/objects/group/f2"), Some(&bob_t), Some(put("f2", 0))).await.0, StatusCode::FORBIDDEN, "members do not make folders");
  assert_eq!(t.call(Method::PUT, &format!("{base}/objects/profile/p1"), Some(&bob_t), Some(put("f1", 0))).await.0, StatusCode::OK);
  assert_eq!(t.call(Method::PUT, &format!("{base}/objects/profile/p2"), Some(&bob_t), Some(put("", 0))).await.0, StatusCode::FORBIDDEN, "unfiled is outside f1");
  assert_eq!(t.call(Method::PUT, &format!("{base}/objects/profile/p3"), Some(&ann_t), Some(put("f2", 0))).await.0, StatusCode::OK);
  assert_eq!(t.call(Method::PUT, &format!("{base}/objects/profile/p1"), Some(&cat_t), Some(put("f1", 1))).await.0, StatusCode::FORBIDDEN, "viewers do not edit");
  assert_eq!(t.call(Method::PUT, &format!("{base}/objects/data/p1"), Some(&cat_t), Some(put("f1", 0))).await.0, StatusCode::OK, "viewers use");
  let (_, ch) = t.call(Method::GET, &format!("{base}/changes?since=0"), Some(&bob_t), None).await;
  let seen: Vec<(String, bool)> = ch["items"].as_array().unwrap().iter().map(|x| (format!("{}/{}", x["kind"].as_str().unwrap(), x["id"].as_str().unwrap()), x["hidden"].as_bool().unwrap_or(false))).collect();
  assert!(seen.contains(&("profile/p1".into(), false)) && seen.contains(&("profile/p3".into(), true)), "{seen:?}");
  // A lock takes the folder the server has, not what the app says.
  let (s, _) = t.call(Method::POST, &format!("{base}/locks/p3"), Some(&bob_t), Some(json!({ "folder": "f1" }))).await;
  assert_eq!(s, StatusCode::FORBIDDEN);

  // Numbers: Bob opens p1 for a while; an open whose browser never started
  // does not count.
  assert_eq!(t.call(Method::POST, &format!("{base}/locks/p1"), Some(&bob_t), Some(json!({}))).await.0, StatusCode::OK);
  t.state.db.now(|c| Ok(c.execute("UPDATE usage SET started_at = started_at - 600", [])?)).unwrap();
  t.call(Method::DELETE, &format!("{base}/locks/p1"), Some(&bob_t), None).await;
  assert_eq!(t.call(Method::POST, &format!("{base}/locks/p1"), Some(&bob_t), Some(json!({}))).await.0, StatusCode::OK);
  let (_, r) = t.call(Method::DELETE, &format!("{base}/locks/p1?failed=true"), Some(&bob_t), None).await;
  assert_eq!(r["released"], true);
  let (s, st) = t.call(Method::GET, &format!("/teams/{id}/stats?days=7"), Some(&ann_t), None).await;
  assert_eq!(s, StatusCode::OK, "{st}");
  assert_eq!((st["totals"]["opens"].as_i64(), st["everyone"].as_bool()), (Some(1), Some(true)));
  assert!(st["totals"]["seconds"].as_i64().unwrap() >= 600);
  assert_eq!(st["profiles"][0]["objectId"], "p1");
  assert_eq!(st["profiles"][0]["lastUserId"], json!(uid(&bob)));
  assert_eq!(st["byDay"].as_array().unwrap().len(), 7);
  let bob_row = st["members"].as_array().unwrap().iter().find(|m| m["userId"] == json!(uid(&bob))).cloned().unwrap();
  assert_eq!((bob_row["opens"].as_i64(), bob_row["edits"].as_i64()), (Some(1), Some(1)));
  let (_, own) = t.call(Method::GET, &format!("/teams/{id}/stats"), Some(&cat_t), None).await;
  assert_eq!((own["everyone"].as_bool(), own["members"].as_array().unwrap().len()), (Some(false), 1), "others see their own");
  assert_eq!(own["members"][0]["edits"], 0, "saving browser data is not an edit");

  // Activity: the owner and admins see everyone's; members and viewers
  // their own only (the app asks for it so).
  let (s, _) = t.call(Method::GET, &format!("{base}/activity"), Some(&bob_t), None).await;
  assert_eq!(s, StatusCode::FORBIDDEN);
  assert_eq!(t.call(Method::GET, &format!("{base}/activity?user={}", uid(&ann)), Some(&bob_t), None).await.0, StatusCode::FORBIDDEN);
  // A copy kept aside in a conflict says so in the log.
  let (s, _) = t.call(Method::PUT, &format!("{base}/objects/profile/p1"), Some(&bob_t), Some(json!({ "baseVersion": 1, "body": b(40, 2), "folder": "f1", "action": "conflict" }))).await;
  assert_eq!(s, StatusCode::OK);
  let (s, a) = t.call(Method::GET, &format!("{base}/activity?user={}", uid(&bob)), Some(&bob_t), None).await;
  assert_eq!(s, StatusCode::OK, "{a}");
  let items = a["items"].as_array().unwrap();
  assert!(items.iter().all(|x| x["userId"] == json!(uid(&bob))), "{a}");
  assert_eq!(items[0]["action"], "conflict", "{a}");
  assert!(items.iter().any(|x| x["action"] == "open"), "{a}");

  // Roles change; folders follow.
  let bob_path = format!("{members}/{}", uid(&bob));
  assert_eq!(t.call(Method::PATCH, &bob_path, Some(&ann_t), Some(json!({ "folders": ["f1", "f2"] }))).await.0, StatusCode::OK);
  let (_, ch) = t.call(Method::GET, &format!("{base}/changes?since=0"), Some(&bob_t), None).await;
  assert!(ch["items"].as_array().unwrap().iter().all(|x| x["hidden"] != json!(true)), "now sees f2");
  assert_eq!(t.call(Method::PATCH, &format!("{members}/{}", uid(&ann)), Some(&ann_t), Some(json!({ "role": "member" }))).await.0, StatusCode::FORBIDDEN);
  assert_eq!(t.call(Method::PATCH, &format!("{members}/{}", uid(&boss)), Some(&boss_t), Some(json!({ "role": "member" }))).await.0, StatusCode::FORBIDDEN);

  // Removing someone needs a new key for everyone who stays.
  let remove = format!("{bob_path}/remove");
  let (s, e) = t.call(Method::POST, &remove, Some(&ann_t), Some(json!({}))).await;
  assert_eq!((s, e["error"]["code"].as_str(), e["error"]["keyVersion"].as_i64()), (StatusCode::CONFLICT, Some("rekey_needed"), Some(2)));
  let stay = json!({ "keyVersion": 2, "keys": { uid(&boss): b(80, 20), uid(&ann): b(80, 21), uid(&cat): b(80, 22) } });
  assert_eq!(t.call(Method::POST, &remove, Some(&ann_t), Some(stay)).await.0, StatusCode::OK);
  assert_eq!(t.call(Method::GET, &format!("{base}/changes"), Some(&bob_t), None).await.0, StatusCode::NOT_FOUND, "Bob is out");
  let (_, sp) = t.call(Method::GET, "/spaces", Some(&cat_t), None).await;
  let team_sp = sp["spaces"].as_array().unwrap().iter().find(|x| x["id"] == json!(id)).cloned().unwrap();
  assert_eq!((team_sp["keyVersion"].as_i64(), team_sp["keys"].as_array().unwrap().len()), (Some(2), 2), "Cat has both keys");

  // Leaving: also with a new key. The owner hands over first.
  let (s, _) = t.call(Method::POST, &format!("{members}/{}/remove", uid(&cat)), Some(&cat_t), Some(json!({ "keyVersion": 3, "keys": { uid(&boss): b(80, 30), uid(&ann): b(80, 31) } }))).await;
  assert_eq!(s, StatusCode::OK);
  assert_eq!(t.call(Method::POST, &format!("{members}/{}/remove", uid(&boss)), Some(&boss_t), Some(json!({}))).await.0, StatusCode::FORBIDDEN);
  assert_eq!(t.call(Method::POST, &format!("/teams/{id}/owner"), Some(&boss_t), Some(json!({ "userId": uid(&ann) }))).await.0, StatusCode::OK);
  let (_, list) = t.call(Method::GET, &members, Some(&boss_t), None).await;
  assert_eq!(list["team"]["ownerId"], json!(uid(&ann)));
  assert_eq!(list["team"]["role"], "admin");
  let (_, a) = t.call(Method::GET, &format!("{base}/activity"), Some(&ann_t), None).await;
  let actions: Vec<&str> = a["items"].as_array().unwrap().iter().map(|x| x["action"].as_str().unwrap()).take(4).collect();
  assert_eq!(actions, vec!["team-transfer", "member-leave", "member-remove", "member-update"]);

  // The owner deletes it; an owner of teams cannot delete their account.
  let (s, e) = t.call(Method::DELETE, "/account", Some(&ann_t), Some(json!({ "authKey": b(32, 1) }))).await;
  assert_eq!((s, e["error"]["code"].as_str()), (StatusCode::CONFLICT, Some("owns_teams")));
  assert_eq!(t.call(Method::DELETE, &format!("/teams/{id}"), Some(&boss_t), None).await.0, StatusCode::FORBIDDEN);
  assert_eq!(t.call(Method::DELETE, &format!("/teams/{id}"), Some(&ann_t), None).await.0, StatusCode::OK);
  assert_eq!(t.call(Method::GET, &members, Some(&ann_t), None).await.0, StatusCode::NOT_FOUND);
}

/* ------------------------------------------------------------ shared sessions */

mod live {
  use futures_util::{SinkExt, StreamExt};
  use tokio_tungstenite::tungstenite::Message;

  pub type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

  pub async fn connect(url: &str) -> Ws {
    tokio_tungstenite::connect_async(url).await.unwrap().0
  }

  /// The next text or binary message, or the close code.
  pub async fn next(ws: &mut Ws) -> Result<Message, u16> {
    loop {
      let m = tokio::time::timeout(std::time::Duration::from_secs(5), ws.next()).await.expect("a message in time");
      match m {
        Some(Ok(Message::Close(f))) => return Err(f.map_or(1005, |f| u16::from(f.code))),
        Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
        Some(Ok(m)) => return Ok(m),
        _ => return Err(1006),
      }
    }
  }

  pub async fn send(ws: &mut Ws, b: Vec<u8>) {
    ws.send(Message::Binary(b.into())).await.unwrap();
  }

  /// Nothing arrives for a moment.
  pub async fn quiet(ws: &mut Ws) -> bool {
    tokio::time::timeout(std::time::Duration::from_millis(300), ws.next()).await.is_err()
  }
}

#[tokio::test]
async fn shared_sessions_pass_sealed_messages() {
  use tokio_tungstenite::tungstenite::Message;
  let t = T::new();
  let (_, boss) = t.register("boss@example.com", "").await;
  t.state.db.now(|c| Ok(camou_sync::db::meta_set(c, "signup", "open")?)).unwrap();
  let (_, ann) = t.register("ann@example.com", "").await;
  let (_, zed) = t.register("zed@example.com", "").await;
  let tok = |v: &Value| v["token"].as_str().unwrap().to_string();
  let uid = |v: &Value| v["user"]["id"].as_str().unwrap().to_string();
  let (boss_t, ann_t) = (tok(&boss), tok(&ann));
  let (_, team) = t.call(Method::POST, "/teams", Some(&boss_t), Some(json!({ "name": "Shop", "wrapped": b(80, 9) }))).await;
  let team = team["id"].as_str().unwrap().to_string();
  let add = json!({ "userId": uid(&ann), "role": "member", "folders": [], "keys": [{ "version": 1, "wrapped": b(80, 10) }] });
  assert_eq!(t.call(Method::POST, &format!("/teams/{team}/members"), Some(&boss_t), Some(add)).await.0, StatusCode::OK);

  // Start a share and send it to a teammate (not to a stranger).
  let (s, sh) = t.call(Method::POST, "/shares", Some(&boss_t), Some(json!({ "control": false, "minutes": 30 }))).await;
  assert_eq!(s, StatusCode::OK, "{sh}");
  let (id, secret) = (sh["id"].as_str().unwrap().to_string(), sh["hostSecret"].as_str().unwrap().to_string());
  let invite = |user: String| json!({ "invites": [{ "userId": user, "sealed": b(64, 1) }] });
  let (s, _) = t.call(Method::POST, &format!("/shares/{id}/invites"), Some(&boss_t), Some(invite(uid(&zed)))).await;
  assert_eq!(s, StatusCode::FORBIDDEN, "only people in a team together");
  let (s, r) = t.call(Method::POST, &format!("/shares/{id}/invites"), Some(&boss_t), Some(invite(uid(&ann)))).await;
  assert_eq!((s, r["sent"].as_i64()), (StatusCode::OK, Some(1)));
  let (_, inbox) = t.call(Method::GET, "/shares/inbox", Some(&ann_t), None).await;
  assert_eq!(inbox["items"][0]["shareId"], json!(id));
  assert_eq!(inbox["items"][0]["sealed"], json!(b(64, 1)));
  let (s, _) = t.call(Method::PATCH, &format!("/shares/{id}"), Some(&ann_t), Some(json!({ "control": true }))).await;
  assert_eq!(s, StatusCode::FORBIDDEN, "only the sharer changes it");

  // The live line, on a real socket.
  let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
  let addr = listener.local_addr().unwrap();
  let app = router(t.state.clone()).into_make_service_with_connect_info::<std::net::SocketAddr>();
  tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
  let base = format!("ws://{addr}/api/v1/shares/{id}");

  let mut bad = live::connect(&format!("{base}/host?secret=nope")).await;
  assert_eq!(live::next(&mut bad).await, Err(4403));
  let mut host = live::connect(&format!("{base}/host?secret={secret}")).await;
  assert_eq!(live::next(&mut host).await, Ok(Message::Text(r#"{"count":0,"type":"viewers"}"#.into())));
  let mut viewer = live::connect(&format!("{base}/view")).await;
  assert_eq!(live::next(&mut viewer).await, Ok(Message::Text(r#"{"online":true,"type":"host"}"#.into())));
  assert_eq!(live::next(&mut host).await, Ok(Message::Text(r#"{"count":1,"type":"viewers"}"#.into())));

  // Frames go to viewers; input goes back only when control is allowed.
  live::send(&mut host, vec![1, 2, 3]).await;
  assert_eq!(live::next(&mut viewer).await, Ok(Message::Binary(vec![1u8, 2, 3].into())));
  live::send(&mut viewer, vec![7]).await;
  assert!(live::quiet(&mut host).await, "view only: input is dropped");
  assert_eq!(t.call(Method::PATCH, &format!("/shares/{id}"), Some(&boss_t), Some(json!({ "control": true }))).await.0, StatusCode::OK);
  live::send(&mut viewer, vec![9]).await;
  assert_eq!(live::next(&mut host).await, Ok(Message::Binary(vec![9u8].into())));
  let (_, mine) = t.call(Method::GET, "/shares", Some(&boss_t), None).await;
  assert_eq!((mine["shares"][0]["viewers"].as_i64(), mine["shares"][0]["hostOnline"].as_bool()), (Some(1), Some(true)));

  // Stopping ends it for everyone and takes it from the inbox.
  assert_eq!(t.call(Method::DELETE, &format!("/shares/{id}"), Some(&boss_t), None).await.0, StatusCode::OK);
  assert_eq!(live::next(&mut viewer).await, Err(4410));
  assert_eq!(live::next(&mut host).await, Err(4410));
  let (_, inbox) = t.call(Method::GET, "/shares/inbox", Some(&ann_t), None).await;
  assert_eq!(inbox["items"].as_array().unwrap().len(), 0);
  let mut late = live::connect(&format!("{base}/view")).await;
  assert_eq!(live::next(&mut late).await, Err(4410));
  let mut unknown = live::connect(&format!("ws://{addr}/api/v1/shares/nothing-here/view")).await;
  assert_eq!(live::next(&mut unknown).await, Err(4404));

  // A share runs out on time.
  let (_, sh2) = t.call(Method::POST, "/shares", Some(&boss_t), Some(json!({ "minutes": 1 }))).await;
  let id2 = sh2["id"].as_str().unwrap().to_string();
  assert!(sh2["expiresAt"].as_i64().unwrap() - camou_sync::util::unix() >= 5 * 60 - 2, "at least 5 minutes");
  let mut v2 = live::connect(&format!("ws://{addr}/api/v1/shares/{id2}/view")).await;
  assert_eq!(live::next(&mut v2).await, Ok(Message::Text(r#"{"online":false,"type":"host"}"#.into())));
  t.state.db.now(|c| Ok(c.execute("UPDATE shares SET expires_at = 1 WHERE ended = 0", [])?)).unwrap();
  assert_eq!(camou_sync::shares::expire(&t.state).await.unwrap(), 1);
  assert_eq!(live::next(&mut v2).await, Err(4410));

  // The page a link opens without the app.
  let res = t.app.clone().oneshot(Request::builder().uri(format!("/s/{id2}")).body(Body::empty()).unwrap()).await.unwrap();
  assert_eq!(res.status(), StatusCode::OK);
  assert!(res.headers()["content-security-policy"].to_str().unwrap().contains("connect-src 'self'"));
  let html = String::from_utf8(res.into_body().collect().await.unwrap().to_bytes().to_vec()).unwrap();
  assert!(html.contains("AES-GCM"));
}

//! Camou Sync: the server behind sync in Camou Manager.
//!
//! It never sees what it stores. Every object body and file chunk arrives
//! encrypted by the app with a key the server does not have; accounts sign in
//! with a key derived from the password on the device, not the password. The
//! server keeps accounts, who belongs to which space, object versions, file
//! chunks, locks and an activity log.

pub mod admin;
pub mod auth;
pub mod config;
pub mod db;
pub mod error;
pub mod events;
pub mod gc;
pub mod objects;
pub mod shares;
pub mod teams;
pub mod util;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use axum::extract::DefaultBodyLimit;
use axum::routing::{delete, get, post, put};
use axum::Router;

pub use config::Config;
use db::Db;

pub struct State {
  pub db: Db,
  pub cfg: Config,
  /// Makes the answers for unknown accounts look like real ones.
  pub secret: [u8; 32],
  pub events: tokio::sync::broadcast::Sender<events::Event>,
  pub limiter: util::Limiter,
  pub blobs_dir: PathBuf,
  /// Shared sessions connected now.
  pub shares: shares::Hub,
}

pub type AppState = Arc<State>;

impl State {
  pub fn open(cfg: Config) -> anyhow::Result<AppState> {
    std::fs::create_dir_all(&cfg.data_dir)?;
    let blobs_dir = cfg.data_dir.join("blobs");
    std::fs::create_dir_all(&blobs_dir)?;
    let db = Db::open(&cfg.data_dir.join("camou-sync.db"))?;
    let secret = db
      .now(|c| {
        if let Some(s) = db::meta_get(c, "secret")? {
          if let Ok(b) = data_encoding::BASE64.decode(s.as_bytes()) {
            if let Ok(a) = <[u8; 32]>::try_from(b.as_slice()) {
              return Ok(a);
            }
          }
        }
        let a: [u8; 32] = util::random();
        db::meta_set(c, "secret", &data_encoding::BASE64.encode(&a))?;
        Ok(a)
      })
      .map_err(|e| anyhow::anyhow!("{}", e.message))?;
    let (events, _) = tokio::sync::broadcast::channel(1024);
    Ok(Arc::new(State { db, cfg, secret, events, limiter: util::Limiter::default(), blobs_dir, shares: shares::Hub::default() }))
  }
}

pub fn router(state: AppState) -> Router {
  let object_limit = state.cfg.max_object_bytes * 2 + (1 << 20);
  let blob_limit = state.cfg.max_blob_bytes + (1 << 16);
  let api = Router::new()
    .route("/info", get(auth::info))
    .route("/prelogin", post(auth::prelogin))
    .route("/register", post(auth::register))
    .route("/login", post(auth::login))
    .route("/recover", post(auth::recover))
    .route("/logout", post(auth::logout))
    .route("/account", get(auth::account).delete(auth::delete_account))
    .route("/account/password", post(auth::change_password))
    .route("/account/name", post(auth::rename))
    .route("/devices", get(auth::devices))
    .route("/devices/{id}", delete(auth::revoke_device))
    .route("/device/start", post(auth::device_start))
    .route("/device/poll", post(auth::device_poll))
    .route("/device/lookup", get(auth::device_lookup))
    .route("/device/approve", post(auth::device_approve))
    .route("/device/deny", post(auth::device_deny))
    .route("/events", get(events::stream))
    .route("/spaces", get(objects::spaces))
    .route("/spaces/{space}/changes", get(objects::changes))
    .route("/spaces/{space}/usage", get(objects::usage))
    .route("/spaces/{space}/objects/{kind}/{id}", get(objects::get_object).put(objects::put_object).delete(objects::delete_object))
    .route("/spaces/{space}/objects/{kind}/{id}/versions", get(objects::versions))
    .route("/spaces/{space}/objects/{kind}/{id}/versions/{version}", get(objects::get_version))
    .route("/spaces/{space}/blobs/missing", post(objects::missing_blobs))
    .route("/spaces/{space}/blobs/{id}", put(objects::put_blob).get(objects::get_blob).layer(DefaultBodyLimit::max(blob_limit)))
    .route("/spaces/{space}/snapshots", get(objects::snapshots).post(objects::create_snapshot))
    .route("/spaces/{space}/snapshots/{id}", get(objects::get_snapshot).delete(objects::delete_snapshot))
    .route("/spaces/{space}/locks", get(objects::locks))
    .route("/spaces/{space}/locks/{object}", post(objects::lock).delete(objects::unlock))
    .route("/spaces/{space}/activity", get(objects::activity))
    .route("/users/lookup", get(teams::lookup))
    .route("/teams", post(teams::create))
    .route("/teams/{space}", axum::routing::patch(teams::rename).delete(teams::delete))
    .route("/teams/{space}/members", get(teams::members).post(teams::add_member))
    .route("/teams/{space}/members/{user}", axum::routing::patch(teams::update_member))
    .route("/teams/{space}/members/{user}/remove", post(teams::remove_member))
    .route("/teams/{space}/owner", post(teams::transfer))
    .route("/teams/{space}/stats", get(teams::stats))
    .route("/shares", get(shares::list).post(shares::create))
    .route("/shares/inbox", get(shares::inbox))
    .route("/shares/inbox/{id}", delete(shares::dismiss))
    .route("/shares/{id}", axum::routing::patch(shares::update).delete(shares::stop))
    .route("/shares/{id}/invites", post(shares::invite))
    .route("/shares/{id}/host", get(shares::host_socket))
    .route("/shares/{id}/view", get(shares::view_socket))
    .route("/admin/users", get(admin::users))
    .route("/admin/users/{id}", axum::routing::patch(admin::update_user).delete(admin::delete_user))
    .route("/admin/invites", get(admin::invites).post(admin::create_invite))
    .route("/admin/invites/{id}", delete(admin::delete_invite))
    .route("/admin/settings", get(admin::settings).patch(admin::update_settings))
    .layer(DefaultBodyLimit::max(object_limit));
  Router::new()
    .nest("/api/v1", api)
    .route("/s/{id}", get(shares::page))
    .route("/", get(|| async { "Camou Sync is running. Add this address to Camou Manager → Settings → Sync.\n" }))
    .with_state(state)
}

pub async fn serve(state: AppState) -> anyhow::Result<()> {
  let addr: SocketAddr = state.cfg.addr;
  let listener = tokio::net::TcpListener::bind(addr).await?;
  tracing::info!(%addr, data = %state.cfg.data_dir.display(), "Camou Sync listening");
  gc::start(state.clone());
  shares::start(state.clone());
  let app = router(state).into_make_service_with_connect_info::<SocketAddr>();
  let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
  tokio::spawn(async move {
    let ctrl_c = tokio::signal::ctrl_c();
    #[cfg(unix)]
    {
      let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("signal handler");
      tokio::select! { _ = ctrl_c => {}, _ = term.recv() => {} }
    }
    #[cfg(not(unix))]
    let _ = ctrl_c.await;
    tracing::info!("stopping");
    let _ = stop_tx.send(true);
  });
  let mut on_stop = stop_rx.clone();
  let server = axum::serve(listener, app).with_graceful_shutdown(async move {
    let _ = on_stop.wait_for(|v| *v).await;
  });
  // The apps' live event streams never end by themselves: give the requests
  // under way a moment, then close everything so the apps reconnect to
  // whatever runs next.
  let mut on_stop = stop_rx;
  let grace = async move {
    let _ = on_stop.wait_for(|v| *v).await;
    tokio::time::sleep(SHUTDOWN_GRACE).await;
  };
  tokio::select! {
    r = server => r?,
    _ = grace => tracing::info!("closed the connections still open"),
  }
  Ok(())
}

const SHUTDOWN_GRACE: std::time::Duration = std::time::Duration::from_secs(5);

use std::process::ExitCode;

use camou_sync::{admin, db, Config, State};

const HELP: &str = "Camou Sync: the sync server for Camou Manager

Usage:
  camou-sync [serve]                 run the server
  camou-sync invite [days] [note]    print an invite code (when sign-up needs one)
  camou-sync users                   list accounts
  camou-sync signup open|invite|closed
  camou-sync admin <email>           make an account an admin
  camou-sync disable <email>         turn an account off (signs it out)
  camou-sync enable <email>
  camou-sync health                  exit 0 if the server answers (for Docker)

Settings (environment):
  CAMOU_SYNC_ADDR           address to listen on (default 0.0.0.0:8787)
  CAMOU_SYNC_DATA           data folder (default ./data)
  CAMOU_SYNC_SIGNUP         open, invite or closed (default invite; the first
                            account can always sign up and becomes admin)
  CAMOU_SYNC_QUOTA_GB       storage per space, 0 for no limit (default 0)
  CAMOU_SYNC_KEEP_VERSIONS  versions kept of each item (default 20)
  CAMOU_SYNC_KEEP_DAYS      and every version younger than this (default 30)
  CAMOU_SYNC_TRUST_PROXY    1 behind a reverse proxy (reads X-Forwarded-For)
  RUST_LOG                  log detail (default info)

Put it behind HTTPS (Caddy, nginx...) when it is reachable from the internet.
";

#[tokio::main]
async fn main() -> ExitCode {
  tracing_subscriber::fmt()
    .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
    .with_target(false)
    .init();
  let args: Vec<String> = std::env::args().skip(1).collect();
  let cmd = args.first().map(String::as_str).unwrap_or("serve");
  if matches!(cmd, "-h" | "--help" | "help") {
    print!("{HELP}");
    return ExitCode::SUCCESS;
  }
  if matches!(cmd, "-V" | "--version" | "version") {
    println!("camou-sync {}", env!("CARGO_PKG_VERSION"));
    return ExitCode::SUCCESS;
  }
  let cfg = match Config::from_env() {
    Ok(c) => c,
    Err(e) => {
      eprintln!("{e}");
      return ExitCode::from(2);
    }
  };
  if cmd == "health" {
    return health(cfg.addr);
  }
  let state = match State::open(cfg) {
    Ok(s) => s,
    Err(e) => {
      eprintln!("could not open the data folder: {e:#}");
      return ExitCode::FAILURE;
    }
  };
  let result: Result<(), String> = match cmd {
    "serve" => camou_sync::serve(state).await.map_err(|e| format!("{e:#}")),
    "invite" => {
      let days = args.get(1).and_then(|d| d.parse().ok()).unwrap_or(7);
      let note = args.get(2).cloned().unwrap_or_default();
      state
        .db
        .now(|c| {
          let admin: String = c.query_row("SELECT id FROM users WHERE is_admin = 1 ORDER BY created_at LIMIT 1", [], |r| r.get(0)).unwrap_or_default();
          admin::make_invite(c, &admin, &note, days)
        })
        .map(|(_, code)| println!("{code}  (valid {days} days)"))
        .map_err(|e| e.message)
    }
    "users" => state
      .db
      .now(|c| admin::list_users(c))
      .map(|users| {
        for u in users {
          println!(
            "{}  {}  {}{}  {} devices  {} bytes",
            u["email"].as_str().unwrap_or(""),
            u["name"].as_str().unwrap_or(""),
            if u["isAdmin"] == true { "admin" } else { "user" },
            if u["disabled"] == true { " (off)" } else { "" },
            u["devices"],
            u["bytes"]
          );
        }
      })
      .map_err(|e| e.message),
    "signup" => match args.get(1).map(String::as_str) {
      Some(m @ ("open" | "invite" | "closed")) => state.db.now(|c| Ok(db::meta_set(c, "signup", m)?)).map(|_| println!("sign-up is now {m}")).map_err(|e| e.message),
      _ => Err("say open, invite or closed".into()),
    },
    "admin" | "disable" | "enable" => match args.get(1) {
      None => Err("which email?".into()),
      Some(email) => state
        .db
        .now(|c| {
          let id = admin::find_user(c, email)?;
          match cmd {
            "admin" => c.execute("UPDATE users SET is_admin = 1 WHERE id = ?1", [&id])?,
            "disable" => {
              c.execute("DELETE FROM sessions WHERE user_id = ?1", [&id])?;
              c.execute("UPDATE users SET disabled = 1 WHERE id = ?1", [&id])?
            }
            _ => c.execute("UPDATE users SET disabled = 0 WHERE id = ?1", [&id])?,
          };
          Ok(())
        })
        .map(|_| println!("done"))
        .map_err(|e| e.message),
    },
    other => Err(format!("unknown command {other}; see camou-sync --help")),
  };
  match result {
    Ok(()) => ExitCode::SUCCESS,
    Err(e) => {
      eprintln!("{e}");
      ExitCode::FAILURE
    }
  }
}

/// Ask the running server for its front page: no curl in a slim image.
fn health(addr: std::net::SocketAddr) -> ExitCode {
  use std::io::{Read, Write};
  let mut addr = addr;
  if addr.ip().is_unspecified() {
    addr.set_ip(std::net::Ipv4Addr::LOCALHOST.into());
  }
  let timeout = std::time::Duration::from_secs(3);
  let answer = std::net::TcpStream::connect_timeout(&addr, timeout).and_then(|mut s| {
    s.set_read_timeout(Some(timeout))?;
    s.write_all(b"GET / HTTP/1.0\r\nHost: localhost\r\n\r\n")?;
    let mut buf = [0u8; 16];
    let n = s.read(&mut buf)?;
    Ok(String::from_utf8_lossy(&buf[..n]).into_owned())
  });
  match answer {
    Ok(line) if line.starts_with("HTTP/1.") && line.contains(" 200") => ExitCode::SUCCESS,
    Ok(line) => {
      eprintln!("unexpected answer: {}", line.lines().next().unwrap_or(""));
      ExitCode::FAILURE
    }
    Err(e) => {
      eprintln!("no answer from {addr}: {e}");
      ExitCode::FAILURE
    }
  }
}

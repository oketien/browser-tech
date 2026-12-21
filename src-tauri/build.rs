fn main() {
  // updater.rs bakes these in (release builds).
  println!("cargo:rerun-if-env-changed=CAMOU_UPDATE_ENDPOINT");
  println!("cargo:rerun-if-env-changed=CAMOU_UPDATE_PUBKEY");
  tauri_build::build()
}

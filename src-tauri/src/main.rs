// No console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
  // An AI client starting the MCP bridge: no window, no second instance.
  if std::env::args().skip(1).any(|a| a == "--mcp") {
    return camou_manager_lib::mcp_stdio();
  }
  camou_manager_lib::run()
}

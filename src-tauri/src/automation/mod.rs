//! Automation (group I): recipes recorded and played back in profiles, the
//! tables their results go to, tasks that run them on a schedule, the tools
//! AI agents use (MCP and the app's own agent) and that agent.

pub mod agent;
pub mod commands;
pub mod handoff;
pub mod recipes;
pub mod runs;
pub mod schedule;
pub mod tables;
pub mod tasks;
pub mod tools;

pub fn init() {
  recipes::init();
  tasks::init();
  // The agent's text and thinking as they stream, into its chat.
  crate::engine::get().on_event(agent::on_engine_event);
  crate::engine::set_host(|name, params| Box::pin(async move { agent::host(&name, params).await }));
}

/// A run ended: its task (if any) notes how it went.
pub(crate) fn on_run_finished(run: &runs::Run) {
  tasks::finished(run);
}

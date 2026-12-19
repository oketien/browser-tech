//! Automation (group I): recipes recorded and played back in profiles, the
//! tables their results go to, and tasks that run them on a schedule.

pub mod commands;
pub mod recipes;
pub mod runs;
pub mod schedule;
pub mod tables;
pub mod tasks;

pub fn init() {
  recipes::init();
  tasks::init();
}

/// A run ended: its task (if any) notes how it went.
pub(crate) fn on_run_finished(run: &runs::Run) {
  tasks::finished(run);
}

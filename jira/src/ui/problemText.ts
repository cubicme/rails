// What the tab says for each failure the dashboard can answer with. Every code has its own words, so a
// failed read never looks like an empty queue and one failure is never mistaken for another.

import type { Problem } from './api';

const TEXT: Record<string, string> = {
  signed_out: 'You are signed out of Jira, or Jira refused the dashboard\'s REST login. Sign in with the twg command on this computer (for a board, also check JIRA_EMAIL and JIRA_API_TOKEN), then press Refresh.',
  forbidden: 'Jira did not allow this read. Check that your account can browse the projects in this view.',
  offline: 'Jira cannot be reached from this computer. Check the network, then try again.',
  network: 'The dashboard server did not answer. Is it still running?',
  timeout: 'Jira took too long to answer. Try again.',
  malformed: 'Jira sent an answer the dashboard could not use. Try again.',
  failed: 'Jira could not complete the read. Try again.',
  cli_missing: 'The twg command was not found by the dashboard server.',
  list_expired: 'This list has expired, for example after a restart of the dashboard. Press Refresh to load it again.',
  scope_unavailable: 'A project or board in this view is not available to your Jira account. Edit the view and choose another.',
  account_mismatch: 'The dashboard\'s Jira REST login (JIRA_EMAIL and JIRA_API_TOKEN) belongs to another account than your twg login. Fix the settings, restart the dashboard, then press Refresh.',
  board_unavailable: 'The board of this view cannot be read: the dashboard has no Jira REST login, or this board is not verified yet. No list is shown. Project-wide unassigned tickets are a separate view; this view stays saved.',
  account_changed: 'Your Jira login changed while this was running. Press Refresh or Try again to reload your views.',
  view_not_found: 'That view no longer exists. The views were reloaded.',
  last_view: 'The last view cannot be removed.',
  too_many: 'There are too many saved views. Remove one first.',
  invalid: 'The dashboard refused this request as invalid.',
  storage_failed: 'The dashboard could not save your views on this computer.',
  bad_answer: 'The dashboard sent an answer this page does not understand.',
};

/** Words for a failure, with the delay when Jira asked for a pause. */
export function problemText(problem: Problem): string {
  if (problem.code === 'throttled') {
    return problem.retryAfterSeconds === undefined
      ? 'Jira asked for a pause. Try again in a little while.'
      : `Jira asked for a pause. Try again in ${problem.retryAfterSeconds} seconds.`;
  }
  return TEXT[problem.code] ?? `The dashboard could not complete this request (${problem.code}).`;
}

'use strict';

// Every scheduled job. Each start function returns { ok, schedule } or
// { ok: false, reason } and handles its own per-tick errors.
const JOBS = [
  ['recurring-invoices', () => require('./recurring-invoices').startRecurringInvoiceJob],
  ['reminders', () => require('./reminders').startReminderJob],
  ['due-soon-reminder', () => require('./due-soon-reminder').startDueSoonReminderJob],
  ['trial-nudge', () => require('./trial-nudge').startTrialNudgeJob],
  ['stale-draft-email', () => require('./stale-draft-email').startStaleDraftEmailJob],
  ['second-stale-draft-email', () => require('./second-stale-draft-email').startSecondStaleDraftEmailJob],
  ['no-invoice-nudge', () => require('./no-invoice-nudge').startNoInvoiceNudgeJob],
  ['second-no-invoice-nudge', () => require('./second-no-invoice-nudge').startSecondNoInvoiceNudgeJob],
  ['pending-quick-invoice-nudge', () => require('./pending-quick-invoice-nudge').startPendingQuickInvoiceNudgeJob],
  ['second-pending-quick-invoice-nudge', () => require('./second-pending-quick-invoice-nudge').startSecondPendingQuickInvoiceNudgeJob],
  ['overdue-digest', () => require('./overdue-freelancer-digest').startOverdueDigestJob],
  ['client-viewed-followup', () => require('./client-viewed-followup').startClientViewedFollowupJob],
  ['second-client-viewed-followup', () => require('./second-client-viewed-followup').startSecondClientViewedFollowupJob],
  ['sent-not-viewed-nudge', () => require('./sent-not-viewed-nudge').startSentNotViewedNudgeJob],
  ['payment-claim-followup', () => require('./pending-payment-claim-followup').startPaymentClaimFollowupJob],
  ['inactive-reengagement', () => require('./inactive-reengagement').startInactiveReengagementJob]
];

// A job that fails to start is logged and skipped: a broken schedule must
// never take down the web process.
function startJobs(log = console) {
  let started = 0;
  for (const [name, load] of JOBS) {
    try {
      const result = load()();
      if (result && result.ok) started += 1;
      else log.warn(`[jobs] ${name} not scheduled: ${result && result.reason}`);
    } catch (err) {
      log.error(`[jobs] ${name} failed to start: ${err && err.message}`);
    }
  }
  log.log(`[jobs] ${started}/${JOBS.length} scheduled`);
  return started;
}

module.exports = { startJobs, JOBS };

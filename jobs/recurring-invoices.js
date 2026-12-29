'use strict';

/*
 * Creates the invoices that are due from recurring schedules, once a day.
 *
 * A schedule is claimed (its next date moved on) before its invoice is made,
 * so a crash or a second server can skip a run but never bill a client twice.
 * With auto-send on, the invoice is emailed and marked sent; otherwise, or if
 * the email cannot go out, it stays a draft and the owner is told.
 */
const { db: realDb } = require('../db');
const emailLib = require('../lib/email');
const { ensurePayLink: realEnsurePayLink } = require('../lib/pay-link');
const { escapeHtml, formatMoney } = require('../lib/html');
const { resolveInvoiceCurrency } = require('../lib/currency');
const { addDays } = require('../lib/recurrence');

// Early, so auto-sent invoices arrive at the start of the client's day.
const DEFAULT_SCHEDULE = '15 6 * * *';

const localIso = (d) => [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');

// The client gets as long to pay as they did on the original invoice.
function dueDate(source, issuedOn, owner) {
  if (source.due_date && source.issued_date) {
    const days = Math.round((new Date(source.due_date) - new Date(source.issued_date)) / 86400000);
    if (days >= 0) return addDays(issuedOn, days);
  }
  const terms = Number(owner.default_payment_terms_days);
  return addDays(issuedOn, terms >= 1 && terms <= 365 ? Math.floor(terms) : 30);
}

function buildDraftReadyEmail(invoice, owner, sendFailed) {
  const amount = formatMoney(invoice.total, resolveInvoiceCurrency(invoice, owner));
  const url = `${(process.env.APP_URL || '').replace(/\/$/, '')}/invoices/${invoice.id}`;
  const why = sendFailed
    ? 'We could not email it to your client, so it is saved as a draft.'
    : 'It is saved as a draft for you to check and send.';
  const line = `Your recurring invoice ${invoice.invoice_number} for ${invoice.client_name} (${amount}) is ready.`;
  return {
    subject: `${invoice.invoice_number} for ${invoice.client_name} is ready to send`,
    text: `${line}\n${why}\n\n${url}`,
    html: `<p>${escapeHtml(line)}</p><p>${escapeHtml(why)}</p><p><a href="${escapeHtml(url)}">Review and send</a></p>`
  };
}

async function runSchedule(schedule, { db, email, ensurePayLink, today, summary, log }) {
  const owner = await db.getUserById(schedule.user_id);
  const source = await db.getInvoiceById(schedule.source_invoice_id, schedule.user_id);
  if (!owner || !source) return;
  if (!(await db.claimRecurringRun(schedule))) {
    summary.skipped += 1;
    return;
  }

  let invoice;
  try {
    invoice = await db.duplicateInvoice(source.id, owner.id, {
      invoice_number: await db.getNextInvoiceNumber(owner.id),
      issued_date: today,
      due_date: dueDate(source, today, owner)
    });
    if (!invoice) throw new Error('source invoice is gone');
  } catch (err) {
    await db.releaseRecurringRun(schedule);
    throw err;
  }
  summary.created += 1;

  // The invoice exists from here on, so nothing below may undo the claim.
  await db.setRecurringLastInvoice(schedule.id, invoice.id);
  invoice.public_token = await db.getOrCreatePublicToken(invoice.id, owner.id);

  let sendFailed = false;
  if (schedule.auto_send) {
    await ensurePayLink(db, invoice, owner);
    const result = await email.sendInvoiceEmail(invoice, owner).catch((err) => ({ ok: false, reason: err && err.message }));
    if (result && result.ok) {
      await db.markInvoiceSentFromShareIntent(invoice.id, owner.id);
      summary.sent += 1;
      return;
    }
    sendFailed = true;
    log.warn(`[recurring] invoice ${invoice.id} not emailed: ${result && result.reason}`);
  }
  if (owner.email) {
    await email.sendEmail({ to: owner.email, ...buildDraftReadyEmail(invoice, owner, sendFailed) });
  }
}

async function processRecurringInvoices(opts = {}) {
  const deps = {
    db: opts.db || realDb,
    email: opts.email || emailLib,
    ensurePayLink: opts.ensurePayLink || realEnsurePayLink,
    today: localIso(opts.now || new Date()),
    log: opts.log || console,
    summary: { found: 0, created: 0, sent: 0, skipped: 0, errors: 0 }
  };
  const due = await deps.db.getDueRecurring();
  deps.summary.found = due.length;
  for (const schedule of due) {
    try {
      await runSchedule(schedule, deps);
    } catch (err) {
      deps.summary.errors += 1;
      deps.log.error(`[recurring] schedule ${schedule.id} failed:`, err && err.message);
    }
  }
  return deps.summary;
}

let task = null;

function startRecurringInvoiceJob(opts = {}) {
  if (process.env.NODE_ENV === 'test' && !opts.force) return { ok: false, reason: 'test_env' };
  if (task) return { ok: false, reason: 'already_running' };
  const cron = opts.cron || require('node-cron');
  const schedule = opts.schedule || process.env.RECURRING_CRON_SCHEDULE || DEFAULT_SCHEDULE;
  const log = opts.log || console;
  const tick = async () => {
    try {
      const s = await processRecurringInvoices(opts);
      if (s.found) log.log(`[recurring] found=${s.found} created=${s.created} sent=${s.sent} skipped=${s.skipped} errors=${s.errors}`);
    } catch (err) {
      log.error('[recurring] run failed:', err && err.message);
    }
  };
  task = cron.schedule(schedule, tick, { timezone: 'UTC' });
  return { ok: true, schedule };
}

module.exports = { processRecurringInvoices, startRecurringInvoiceJob, dueDate, buildDraftReadyEmail };

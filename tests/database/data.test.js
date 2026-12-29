'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { db, pool, start, stop, makeUser, makeInvoice } = require('./setup');
const { processOverdueReminders } = require('../../jobs/reminders');
const { processRecurringInvoices } = require('../../jobs/recurring-invoices');
const { monthlyRevenue, invoiceTotals } = require('../../lib/invoice-stats');
const { ensurePayLink } = require('../../lib/pay-link');
const stripeLinks = require('../../lib/stripe-payment-link');

before(start);
after(stop);

const today = new Date().toISOString().slice(0, 10);
const quiet = { log() {}, warn() {}, error() {} };
const reload = (invoice) => db.getInvoiceById(invoice.id, invoice.user_id);

test('an overdue invoice is reminded once, not every day', async () => {
  const user = await makeUser({ plan: 'pro' });
  await makeInvoice(user, { due_in: -5 });
  const sent = [];
  const run = () => processOverdueReminders({ db, log: quiet, sendEmail: async (m) => { sent.push(m); return { ok: true }; } });
  assert.equal((await run()).sent, 1);
  assert.equal((await run()).sent, 0);
  assert.equal(sent.length, 1);
});

test('a manual reminder also holds back the automatic one', async () => {
  const user = await makeUser({ plan: 'pro' });
  const invoice = await makeInvoice(user, { due_in: -5 });
  assert.ok(await db.markInvoiceReminderSent(invoice.id, user.id));
  assert.ok(!(await db.getOverdueInvoicesForReminders(3)).some((r) => r.invoice_id === invoice.id));
});

test('part payments add up, settle the invoice, and can be taken back', async () => {
  const user = await makeUser();
  const invoice = await makeInvoice(user, { total: 300 });

  const first = await db.recordPayment(invoice.id, user.id, { amount: 100, method: 'cash', paid_on: today });
  assert.equal(first.invoice.status, 'sent');
  assert.equal(Number(first.invoice.amount_paid), 100);

  const over = await db.recordPayment(invoice.id, user.id, { amount: 200.01 });
  assert.deepEqual(over, { error: 'too_much', balance: 200 });

  const last = await db.recordPayment(invoice.id, user.id, { amount: 200 });
  assert.equal(last.invoice.status, 'paid');
  assert.ok(last.invoice.paid_at);
  assert.equal((await db.recordPayment(invoice.id, user.id, { amount: 1 })).error, 'not_open');

  const reopened = await db.deletePayment(last.payment.id, invoice.id, user.id);
  assert.equal(reopened.status, 'sent');
  assert.equal(Number(reopened.amount_paid), 100);
});

test('payments are refused on drafts and on other people\'s invoices', async () => {
  const user = await makeUser();
  const stranger = await makeUser();
  const draft = await makeInvoice(user, { status: 'draft' });
  const sent = await makeInvoice(user);
  assert.equal((await db.recordPayment(draft.id, user.id, { amount: 5 })).error, 'not_open');
  assert.equal((await db.recordPayment(sent.id, stranger.id, { amount: 5 })).error, 'not_found');
  const { payment } = await db.recordPayment(sent.id, user.id, { amount: 5 });
  assert.equal(await db.deletePayment(payment.id, sent.id, stranger.id), null);
});

test('two payments at once cannot overpay an invoice', async () => {
  const user = await makeUser();
  const invoice = await makeInvoice(user, { total: 100 });
  const results = await Promise.all([1, 2, 3].map(() => db.recordPayment(invoice.id, user.id, { amount: 60 })));
  assert.equal(results.filter((r) => r.payment).length, 1);
  assert.equal(Number((await reload(invoice)).amount_paid), 60);
});

test('a Stripe payment counts once however often it is delivered', async () => {
  const user = await makeUser({ plan: 'pro' });
  const invoice = await makeInvoice(user, { total: 250 });
  await db.setInvoicePaymentLink(invoice.id, user.id, 'https://buy.test/x', 'plink_once', 250);
  const paid = await db.markInvoicePaidByPaymentLinkId('plink_once', { sessionId: 'cs_1', amount: 250 });
  assert.equal(paid.status, 'paid');
  assert.equal(paid.was_paid, false);
  assert.equal(await db.markInvoicePaidByPaymentLinkId('plink_once', { sessionId: 'cs_1', amount: 250 }), null);
  const [payment] = await db.getPaymentsForInvoice(invoice.id);
  assert.equal(await db.deletePayment(payment.id, invoice.id, user.id), null, 'card payments stay on record');
});

test('a payment on a replaced link still finds its invoice', async () => {
  const user = await makeUser({ plan: 'pro' });
  const invoice = await makeInvoice(user, { total: 80 });
  const paid = await db.markInvoicePaidByPaymentLinkId('plink_gone', { sessionId: 'cs_2', amount: 50, invoiceId: invoice.id });
  assert.equal(paid.id, invoice.id);
  assert.equal(paid.status, 'sent');
  assert.equal(await db.markInvoicePaidByPaymentLinkId('plink_unknown', { sessionId: 'cs_3', amount: 50 }), null);
});

test('the pay link follows the balance', async (t) => {
  let made = 0;
  const off = [];
  t.mock.method(stripeLinks, 'createInvoicePaymentLink', async (i) => { made += 1; return { id: `plink_${i.id}_${made}`, url: `https://buy.test/${i.total}` }; });
  t.mock.method(stripeLinks, 'deactivatePaymentLink', async (id) => { off.push(id); });
  const user = await makeUser({ plan: 'pro' });
  const invoice = await makeInvoice(user, { total: 500 });

  await Promise.all([ensurePayLink(db, await reload(invoice), user), ensurePayLink(db, await reload(invoice), user)]);
  assert.equal(made, 1, 'simultaneous requests share one link');
  assert.equal((await reload(invoice)).payment_link_url, 'https://buy.test/500');
  await ensurePayLink(db, await reload(invoice), user);
  await ensurePayLink(db, { ...invoice }, user);
  assert.equal(made, 1, 'a copy read before the link was saved does not make another');

  const { invoice: part } = await db.recordPayment(invoice.id, user.id, { amount: 200 });
  await ensurePayLink(db, part, user);
  assert.equal((await reload(invoice)).payment_link_url, 'https://buy.test/300');
  assert.deepEqual(off, [`plink_${invoice.id}_1`]);

  const { invoice: settled } = await db.recordPayment(invoice.id, user.id, { amount: 300 });
  await ensurePayLink(db, settled, user);
  assert.equal((await reload(invoice)).payment_link_url, null);

  const free = await makeUser();
  await ensurePayLink(db, await makeInvoice(free), free);
  assert.equal(made, 2, 'the free plan gets no pay link');
});

test('invoices to the same client share one client record', async () => {
  const user = await makeUser();
  const a = await makeInvoice(user, { client_email: 'Same@client.test' });
  const b = await makeInvoice(user, { client_email: 'same@client.test', client_name: 'Acme Ltd', client_phone: '+15551234567' });
  const c = await makeInvoice(user, { client_email: 'other@client.test' });
  assert.equal((await reload(a)).client_id, (await reload(b)).client_id);
  assert.notEqual((await reload(a)).client_id, (await reload(c)).client_id);
  assert.equal((await db.getClientsByUser(user.id)).length, 2);
});

test('editing a client updates unpaid invoices and leaves paid ones alone', async () => {
  const user = await makeUser();
  const paid = await makeInvoice(user, { status: 'paid' });
  const open = await makeInvoice(user, { client_phone: '+15551234567' });
  const other = await makeInvoice(user, { client_email: 'taken@client.test' });
  const { client_id: id } = await reload(open);

  await db.updateClient(id, user.id, { name: 'New name', email: 'new@acme.test', phone: null, address: null, notes: 'Pays late' });
  assert.equal((await reload(open)).client_name, 'New name');
  assert.equal((await reload(paid)).client_name, 'Acme');
  const client = await db.getClientById(id, user.id);
  assert.equal(client.phone, null);
  assert.equal(client.notes, 'Pays late');
  assert.equal((await db.getClientsByUser(user.id)).length, 2, 'no duplicate client appears');

  const clash = await db.updateClient(id, user.id, { name: 'X', email: 'TAKEN@client.test' });
  assert.deepEqual(clash, { error: 'taken' });
  assert.equal((await reload(other)).client_name, 'Acme');
  assert.equal(await db.updateClient(id, (await makeUser()).id, { name: 'X' }), null);
});

test('duplicating keeps the currency and the client\'s current details', async () => {
  const user = await makeUser();
  const source = await makeInvoice(user, { currency: 'EUR', client_phone: '+15551234567', status: 'paid' });
  const { client_id: id } = await reload(source);
  await db.updateClient(id, user.id, { name: 'Acme GmbH', email: 'pay@acme.test', phone: '+491701234567' });
  const dates = { issued_date: today, due_date: today };
  const copy = await db.duplicateInvoice(source.id, user.id, { invoice_number: 'D-1', ...dates });
  assert.equal(copy.currency, 'EUR');
  assert.equal(copy.client_name, 'Acme GmbH');
  assert.equal(copy.client_phone, '+491701234567');
  assert.equal(copy.status, 'draft');
  const blank = await db.duplicateInvoice(source.id, user.id, { invoice_number: 'D-2', ...dates, clearClient: true });
  assert.equal(blank.client_name, '');
  assert.equal(blank.client_id, null);
});

test('a due schedule makes one invoice, even with two servers running', async () => {
  const user = await makeUser({ plan: 'pro' });
  const source = await makeInvoice(user, { status: 'paid', total: 75 });
  await db.saveRecurring(source.id, user.id, { frequency: 'monthly', first_run: today, auto_send: true });
  const emails = [];
  const email = {
    sendInvoiceEmail: async (i) => { emails.push(i); return { ok: true }; },
    sendEmail: async () => { throw new Error('no owner email expected'); }
  };
  const run = () => processRecurringInvoices({ email, log: quiet, ensurePayLink: async () => {} });
  const summaries = await Promise.all([run(), run()]);
  assert.equal(summaries.reduce((sum, s) => sum + s.created, 0), 1);
  assert.equal(emails.length, 1);
  assert.equal((await run()).found, 0);

  const [schedule] = await db.getRecurringByUser(user.id);
  assert.ok(schedule.next_run > today);
  const created = await db.getInvoiceById(schedule.last_invoice_id, user.id);
  assert.equal(created.status, 'sent');
  assert.equal(Number(created.total), 75);
  assert.equal(Number(created.amount_paid), 0);
  assert.ok(created.public_token);
});

test('without auto-send the copy waits as a draft and the owner is told', async () => {
  const user = await makeUser({ plan: 'pro' });
  const source = await makeInvoice(user);
  await db.saveRecurring(source.id, user.id, { frequency: 'weekly', first_run: today, end_date: today, auto_send: false });
  const told = [];
  const s = await processRecurringInvoices({ log: quiet, email: { sendEmail: async (m) => { told.push(m); return { ok: true }; } } });
  assert.equal(s.created, 1);
  assert.equal(told[0].to, user.email);
  const [schedule] = await db.getRecurringByUser(user.id);
  assert.equal(schedule.active, false, 'the schedule ends after its last date');
  assert.equal((await db.getInvoiceById(schedule.last_invoice_id, user.id)).status, 'draft');
  assert.deepEqual(await db.setRecurringActive(schedule.id, user.id, true), { error: 'ended' });
});

test('schedules wait while the plan is free or they are paused', async () => {
  const user = await makeUser();
  const source = await makeInvoice(user);
  await db.saveRecurring(source.id, user.id, { frequency: 'weekly', first_run: today });
  const mine = async () => (await db.getDueRecurring()).filter((r) => r.user_id === user.id).length;
  assert.equal(await mine(), 0);
  await db.updateUser(user.id, { plan: 'pro' });
  assert.equal(await mine(), 1);
  const [schedule] = await db.getRecurringByUser(user.id);
  await db.setRecurringActive(schedule.id, user.id, false);
  assert.equal(await mine(), 0);
  assert.equal(await db.setRecurringActive(schedule.id, (await makeUser()).id, true), null);
});

test('a run that fails before its invoice exists is tried again', async (t) => {
  const user = await makeUser({ plan: 'pro' });
  const source = await makeInvoice(user);
  await db.saveRecurring(source.id, user.id, { frequency: 'monthly', first_run: today });
  const broken = t.mock.method(db, 'duplicateInvoice', async () => { throw new Error('down'); });
  assert.equal((await processRecurringInvoices({ log: quiet, email: {} })).errors, 1);
  broken.mock.restore();
  assert.equal((await db.getRecurringByUser(user.id))[0].next_run, today);
  await db.deleteRecurring((await db.getRecurringByUser(user.id))[0].id, user.id);
});

test('dashboard figures count part payments and skip other currencies', async () => {
  const user = await makeUser({ default_currency: 'USD' });
  const part = await makeInvoice(user, { total: 100 });
  await db.recordPayment(part.id, user.id, { amount: 40, paid_on: today });
  await makeInvoice(user, { total: 25, status: 'paid' });
  await makeInvoice(user, { total: 999, status: 'paid', currency: 'EUR' });

  const stats = await db.getRecentRevenueStats(user.id, 30);
  assert.equal(Number(stats.totalPaid), 65);

  const invoices = (await db.getInvoicesByUser(user.id)).filter((i) => i.currency !== 'EUR');
  assert.deepEqual(invoiceTotals(invoices), { invoiced: 125, collected: 65, outstanding: 60 });
  assert.equal(monthlyRevenue(invoices, { payments: await db.getPaymentsByUser(user.id) }).total, 65);
});

test('the client page knows what has been paid', async () => {
  const user = await makeUser();
  const invoice = await makeInvoice(user);
  await db.recordPayment(invoice.id, user.id, { amount: 30 });
  const token = await db.getOrCreatePublicToken(invoice.id, user.id);
  assert.equal(Number((await db.getInvoiceByPublicToken(token)).amount_paid), 30);
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM payments WHERE invoice_id = $1', [invoice.id]);
  assert.equal(rows[0].n, 1);
});

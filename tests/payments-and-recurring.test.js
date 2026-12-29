'use strict';

// Balances, schedule dates, the pay link rules, the Stripe webhook for bank
// debits, and who may record payments, repeat invoices or change a password.
process.env.NODE_ENV = 'test';
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const bcrypt = require('bcrypt');

const stub = (id, exports) => {
  const file = require.resolve(id);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};

let calls;
let owner;
let event;
let recordError;
const note = (name, result) => async (...args) => { calls.push([name, ...args]); return result; };
const db = {
  getUserById: async () => owner,
  getUserByEmail: async () => owner,
  updateUser: note('updateUser', {}),
  endSessions: note('endSessions'),
  getInvoiceById: async () => null,
  recordPayment: note('recordPayment', { error: 'not_found' }),
  saveRecurring: note('saveRecurring', { id: 1 }),
  setInvoicePaymentLink: note('setInvoicePaymentLink'),
  markInvoicePaidByPaymentLinkId: async (...args) => {
    calls.push(['record', ...args]);
    if (recordError) throw recordError;
    return null;
  }
};
stub('../db', { db, pool: { query: async () => ({ rows: [] }) } });
stub('stripe', () => ({ webhooks: { constructEvent: () => event } }));
stub('../lib/stripe-payment-link', {
  createInvoicePaymentLink: async (invoice) => {
    calls.push(['createLink', invoice.total]);
    return { id: 'plink_new', url: 'https://buy.stripe.test/new' };
  },
  deactivatePaymentLink: async (id) => { calls.push(['deactivate', id]); }
});

const { balanceDue, amountCollected, describeDue } = require('../lib/balance');
const { occurrence, nextOccurrence, isIsoDate } = require('../lib/recurrence');
const { ensurePayLink } = require('../lib/pay-link');

const named = (name) => calls.filter(([n]) => n === name);

beforeEach(async () => {
  calls = [];
  recordError = null;
  owner = { id: 7, plan: 'pro', email: 'o@example.test', password_hash: await bcrypt.hash('old-password', 4) };
});

async function request(path, body, session = { user: { id: 7, email: 'o@example.test' } }) {
  const app = express();
  app.use((req, res, next) => { req.session = session; next(); });
  app.use(express.urlencoded({ extended: true }));
  app.use('/invoices', require('../routes/payments'));
  app.use('/recurring', require('../routes/recurring'));
  app.use('/billing', require('../routes/billing'));
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: 'POST', redirect: 'manual', body: new URLSearchParams(body)
    });
    return { status: res.status, location: res.headers.get('location'), flash: session.flash };
  } finally {
    server.close();
  }
}

test('a balance is the total less what was paid, and never negative', () => {
  assert.equal(balanceDue({ total: '800.10', amount_paid: '300.05', status: 'sent' }), 500.05);
  assert.equal(balanceDue({ total: 100, amount_paid: 120, status: 'sent' }), 0);
  assert.equal(balanceDue({ total: 100, amount_paid: 0, status: 'paid' }), 0);
  assert.equal(amountCollected({ total: 100, amount_paid: 0, status: 'paid' }), 100);
  assert.equal(describeDue({ total: 800, amount_paid: 300, currency: 'USD', status: 'sent' }), '$500.00 (the balance of $800.00)');
});

test('monthly dates keep to the 31st and missed runs are skipped', () => {
  assert.equal(occurrence('2027-01-31', 'monthly', 1), '2027-02-28');
  assert.equal(occurrence('2027-01-31', 'monthly', 2), '2027-03-31');
  assert.equal(occurrence('2028-02-29', 'yearly', 1), '2029-02-28');
  assert.equal(nextOccurrence('2027-01-15', 'monthly', '2027-04-20'), '2027-05-15');
  assert.equal(isIsoDate('2027-02-30'), false);
});

test('a pay link is made for the balance, once, and only on a paid plan', async () => {
  const invoice = { id: 1, total: 800, amount_paid: 300, status: 'sent' };
  await Promise.all([ensurePayLink(db, { ...invoice }, owner), ensurePayLink(db, invoice, owner)]);
  assert.deepEqual(named('createLink'), [['createLink', 500]]);
  assert.equal(invoice.payment_link_url, 'https://buy.stripe.test/new');

  calls = [];
  await ensurePayLink(db, invoice, owner);
  assert.equal(calls.length, 0, 'a correct link is left alone');

  await ensurePayLink(db, { id: 2, total: 50, status: 'sent' }, { ...owner, plan: 'free' });
  assert.equal(calls.length, 0);
});

test('a paid invoice loses its pay link', async () => {
  const invoice = { id: 3, total: 90, status: 'paid', payment_link_url: 'x', payment_link_id: 'plink_old', payment_link_amount: 90 };
  await ensurePayLink(db, invoice, owner);
  assert.equal(invoice.payment_link_url, null);
  assert.deepEqual(named('deactivate'), [['deactivate', 'plink_old']]);
});

const checkout = (type, extra) => ({
  type,
  data: { object: { id: 'cs_1', mode: 'payment', payment_link: 'plink_1', currency: 'usd', amount_total: 12345, metadata: { invoice_id: '9' }, ...extra } }
});

test('a bank debit counts when it clears, not when it is started', async () => {
  event = checkout('checkout.session.completed', { payment_status: 'unpaid' });
  assert.equal((await request('/billing/webhook', {})).status, 200);
  assert.equal(named('record').length, 0);

  event = checkout('checkout.session.async_payment_succeeded', { payment_status: 'paid' });
  assert.equal((await request('/billing/webhook', {})).status, 200);
  assert.deepEqual(named('record'), [['record', 'plink_1', { sessionId: 'cs_1', amount: 123.45, invoiceId: 9 }]]);
});

test('Stripe is told to retry when a payment could not be saved', async () => {
  event = checkout('checkout.session.completed', { payment_status: 'paid' });
  recordError = new Error('database is down');
  assert.equal((await request('/billing/webhook', {})).status, 500);
});

test('a payment must be a real amount', async () => {
  for (const amount of ['', '0', '-5', 'abc']) {
    await request('/invoices/1/payments', { amount, method: 'cash', paid_on: '2026-01-05' });
  }
  assert.equal(named('recordPayment').length, 0);
});

test('schedules need a paid plan and sensible dates', async () => {
  const body = { invoice_id: '4', frequency: 'monthly', first_run: '2999-01-31', auto_send: '1' };
  const saved = await request('/recurring', body);
  assert.equal(saved.location, '/invoices/4');
  assert.deepEqual(named('saveRecurring')[0].slice(1), [4, 7, { frequency: 'monthly', first_run: '2999-01-31', end_date: null, auto_send: true }]);

  calls = [];
  await request('/recurring', { ...body, first_run: '2001-01-01' });
  await request('/recurring', { ...body, frequency: 'constructor' });
  await request('/recurring', { ...body, end_date: '2998-01-01' });
  owner.plan = 'free';
  await request('/recurring', body);
  assert.equal(named('saveRecurring').length, 0);
});

test('changing a password needs the current one and ends other sessions', async () => {
  const wrong = await request('/billing/password', { current_password: 'guess', new_password: 'new-password' });
  assert.equal(wrong.flash.type, 'error');
  const short = await request('/billing/password', { current_password: 'old-password', new_password: 'short' });
  assert.equal(short.flash.type, 'error');
  assert.equal(calls.length, 0);

  const done = await request('/billing/password', { current_password: 'old-password', new_password: 'new-password' });
  assert.equal(done.flash.type, 'success');
  assert.ok(await bcrypt.compare('new-password', named('updateUser')[0][2].password_hash));
  assert.deepEqual(named('endSessions'), [['endSessions', 7]]);
});

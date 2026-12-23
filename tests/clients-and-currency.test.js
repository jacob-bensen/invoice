'use strict';

const assert = require('assert');
const path = require('path');
const ejs = require('ejs');
const { createInvoicePaymentLink } = require('../lib/stripe-payment-link');
const { buildShareSurfaceForInvoice } = require('../lib/share-link');
const { summarizeClients } = require('../lib/invoice-stats');
const { signIn } = require('../lib/sign-in');

process.env.APP_URL = 'https://example.test';
const invoice = {
  id: 1, invoice_number: 'INV-1', client_name: 'Ann', client_email: 'ann@x.test',
  total: '1500.00', status: 'sent', public_token: 'cafef00ddeadbeef'
};

async function charge(overrides, user) {
  let price;
  await createInvoicePaymentLink({ ...invoice, ...overrides }, user, {
    products: { create: async () => ({ id: 'p' }) },
    prices: { create: async (p) => { price = p; return { id: 'x' }; } },
    paymentLinks: { create: async () => ({ id: 'l', url: 'u' }) }
  });
  return [price.unit_amount, price.currency];
}

const tests = {
  'Stripe charges in the invoice currency, then the owner default': async () => {
    assert.deepStrictEqual(await charge({ currency: 'EUR' }, { id: 1, default_currency: 'GBP' }), [150000, 'eur']);
    assert.deepStrictEqual(await charge({}, { id: 1, default_currency: 'GBP' }), [150000, 'gbp']);
  },
  'Stripe is sent whole yen': async () => {
    assert.deepStrictEqual(await charge({ currency: 'JPY' }, { id: 1 }), [1500, 'jpy']);
  },
  'share messages use the invoice currency': () => {
    const { shareIntents } = buildShareSurfaceForInvoice({ ...invoice, currency: 'EUR' });
    assert.ok(shareIntents.body.includes('€1,500.00'), shareIntents.body);
  },
  'client totals leave out other currencies': () => {
    const [c] = summarizeClients([{ ...invoice, currency: 'EUR' }, { ...invoice, id: 2, currency: 'USD' }], { currency: 'USD' });
    assert.strictEqual(c.invoiceCount, 2);
    assert.strictEqual(c.invoiced, 1500);
  },
  'clients page lists clients, escapes names and prefills a new invoice': async () => {
    const view = path.join(__dirname, '..', 'views', 'clients.ejs');
    const base = { title: 'Clients', user: { id: 1, plan: 'pro', name: 'M' }, currencySymbol: '$', csrfToken: 't' };
    const html = await ejs.renderFile(view, {
      ...base, clients: summarizeClients([{ ...invoice, client_name: '<b>Ann</b>' }], { currency: 'USD' })
    });
    assert.ok(html.includes('&lt;b&gt;Ann') && !html.includes('<b>Ann'));
    assert.ok(html.includes('$1,500.00'));
    assert.ok(html.includes('client_email=ann%40x.test'));
    assert.ok((await ejs.renderFile(view, { ...base, clients: [] })).includes('No clients yet'));
  },
  'signing in replaces the session id': async () => {
    const req = {};
    req.session = { planted: true, regenerate(cb) { req.session = {}; cb(); } };
    await signIn(req, { id: 7, plan: 'free' });
    assert.strictEqual(req.session.user.id, 7);
    assert.strictEqual(req.session.planted, undefined);
  }
};

(async () => {
  let failed = 0;
  for (const [name, fn] of Object.entries(tests)) {
    try { await fn(); console.log('  PASS', name); } catch (e) { failed++; console.error('  FAIL', name, e); }
  }
  process.exit(failed ? 1 : 0);
})();

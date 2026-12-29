const express = require('express');
const { db } = require('../db');
const { requireAuth } = require('../middleware/auth');
const { getCurrencySymbol, formatMoney } = require('../lib/currency');
const { normalizeClientPhone } = require('../lib/phone');
const { displayStatus, summarizeClients } = require('../lib/invoice-stats');
const { amountPaid, balanceDue } = require('../lib/balance');

const router = express.Router();
const ID = /^[1-9]\d{0,8}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Everyone the user has invoiced.
router.get('/', requireAuth, async (req, res, next) => {
  try {
    const [invoices, user] = await Promise.all([
      db.getInvoicesByUser(req.session.user.id),
      db.getUserById(req.session.user.id)
    ]);
    const currency = (user && user.default_currency) || 'USD';
    res.render('clients', {
      title: 'Clients',
      user,
      clients: summarizeClients(invoices, { currency }),
      currencySymbol: getCurrencySymbol(currency),
      noindex: true
    });
  } catch (err) {
    next(err);
  }
});

async function renderClient(req, res, client, { form, flash } = {}) {
  const [all, user] = await Promise.all([
    db.getInvoicesByUser(req.session.user.id),
    db.getUserById(req.session.user.id)
  ]);
  const currency = (user && user.default_currency) || 'USD';
  const invoices = all.filter((i) => i.client_id === client.id);
  const [summary] = summarizeClients(invoices, { currency });
  res.render('client', {
    title: client.name,
    user,
    client,
    form: form || client,
    flash,
    summary: summary || { invoiceCount: 0, invoiced: 0, outstanding: 0 },
    invoices: invoices.map((i) => ({ ...i, shown: displayStatus(i), partPaid: amountPaid(i) > 0 && balanceDue(i) > 0, balance: balanceDue(i) })),
    currency,
    formatMoney,
    noindex: true
  });
}

router.get('/:id', requireAuth, async (req, res, next) => {
  if (!ID.test(req.params.id)) return res.redirect('/clients');
  try {
    const client = await db.getClientById(Number(req.params.id), req.session.user.id);
    if (!client) return res.redirect('/clients');
    const flash = req.session.flash;
    delete req.session.flash;
    await renderClient(req, res, client, { flash });
  } catch (err) {
    next(err);
  }
});

router.post('/:id', requireAuth, async (req, res, next) => {
  if (!ID.test(req.params.id)) return res.redirect('/clients');
  try {
    const client = await db.getClientById(Number(req.params.id), req.session.user.id);
    if (!client) return res.redirect('/clients');
    const text = (key, max) => String(req.body[key] || '').trim().slice(0, max);
    const form = {
      name: text('name', 255), email: text('email', 255), phone: text('phone', 40),
      address: text('address', 1000), notes: text('notes', 5000)
    };
    const fail = (message) => {
      res.status(422);
      return renderClient(req, res, client, { form, flash: { type: 'error', message } });
    };
    if (!form.name) return await fail('A client needs a name.');
    if (form.email && !EMAIL.test(form.email)) return await fail('That email address does not look right.');
    const phone = normalizeClientPhone(form.phone);
    if (form.phone && !phone) return await fail('That phone number does not look right. Include the country code, like +1 555 123 4567.');

    const saved = await db.updateClient(client.id, req.session.user.id, { ...form, phone });
    if (saved && saved.error === 'taken') return await fail('You already have another client with that email or name.');
    req.session.flash = { type: 'success', message: 'Client saved. Their unpaid invoices show the new details.' };
    res.redirect(`/clients/${client.id}`);
  } catch (err) {
    next(err);
  }
});

module.exports = router;

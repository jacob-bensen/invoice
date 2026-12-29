'use strict';

// Payments recorded against an invoice. Mounted under /invoices.
const express = require('express');
const { db } = require('../db');
const { requireAuth } = require('../middleware/auth');
const { balanceDue, round } = require('../lib/balance');
const { isIsoDate } = require('../lib/recurrence');
const { formatMoney, resolveInvoiceCurrency } = require('../lib/currency');
const { ensurePayLink } = require('../lib/pay-link');
const { announcePaid } = require('../lib/invoice-paid');

const router = express.Router();

// What an owner can choose. 'stripe' rows come from the webhook only.
const PAYMENT_METHODS = Object.freeze({
  bank_transfer: 'Bank transfer',
  cash: 'Cash',
  check: 'Check',
  card: 'Card',
  paypal: 'PayPal',
  venmo: 'Venmo',
  zelle: 'Zelle',
  other: 'Other'
});
const NOTE_MAX = 200;
const ID = /^[1-9]\d{0,8}$/;

router.post('/:id/payments', requireAuth, async (req, res, next) => {
  if (!ID.test(req.params.id)) return res.redirect('/invoices');
  const back = `/invoices/${req.params.id}`;
  const fail = (message) => {
    req.session.flash = { type: 'error', message };
    res.redirect(back);
  };
  try {
    const amount = round(Number(req.body.amount));
    if (!(amount > 0)) return fail('Enter the amount you received.');
    const paidOn = req.body.paid_on;
    if (paidOn && !isIsoDate(paidOn)) return fail('Enter the date you were paid.');

    const user = await db.getUserById(req.session.user.id);
    if (!user) return res.redirect('/auth/login');
    const result = await db.recordPayment(Number(req.params.id), user.id, {
      amount,
      method: Object.hasOwn(PAYMENT_METHODS, req.body.method) ? req.body.method : 'other',
      paid_on: paidOn || null,
      note: String(req.body.note || '').trim().slice(0, NOTE_MAX) || null
    });
    if (result.error === 'not_found') return res.redirect('/invoices');
    if (result.error === 'not_open') return fail('Payments can be recorded once an invoice has been sent and until it is paid.');

    const { invoice } = result;
    const money = (n, i) => formatMoney(n, resolveInvoiceCurrency(i, user));
    if (result.error === 'too_much') {
      const current = await db.getInvoiceById(Number(req.params.id), user.id);
      return fail(`That is more than the ${money(result.balance, current)} still owed.`);
    }

    await ensurePayLink(db, invoice, user);
    if (invoice.status === 'paid') announcePaid(db, invoice, user);
    req.session.flash = {
      type: 'success',
      message: invoice.status === 'paid'
        ? `Payment recorded. ${invoice.invoice_number} is fully paid.`
        : `Payment recorded. ${money(balanceDue(invoice), invoice)} still to come.`
    };
    res.redirect(back);
  } catch (err) {
    next(err);
  }
});

router.post('/:id/payments/:paymentId/delete', requireAuth, async (req, res, next) => {
  if (!ID.test(req.params.id) || !ID.test(req.params.paymentId)) return res.redirect('/invoices');
  try {
    const invoice = await db.deletePayment(Number(req.params.paymentId), Number(req.params.id), req.session.user.id);
    if (invoice) await ensurePayLink(db, invoice, await db.getUserById(req.session.user.id));
    req.session.flash = invoice
      ? { type: 'success', message: 'Payment removed.' }
      : { type: 'error', message: 'That payment could not be removed.' };
    res.redirect(`/invoices/${req.params.id}`);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
module.exports.PAYMENT_METHODS = PAYMENT_METHODS;

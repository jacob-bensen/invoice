'use strict';

// Schedules that send a copy of an invoice on a repeating date.
const express = require('express');
const { db } = require('../db');
const { requireAuth } = require('../middleware/auth');
const { FREQUENCIES, isIsoDate } = require('../lib/recurrence');
const { formatMoney, resolveInvoiceCurrency } = require('../lib/currency');
const { PAID_PLANS } = require('../lib/pay-link');

const router = express.Router();
const ID = /^[1-9]\d{0,8}$/;

router.get('/', requireAuth, async (req, res, next) => {
  try {
    const [user, schedules] = await Promise.all([
      db.getUserById(req.session.user.id),
      db.getRecurringByUser(req.session.user.id)
    ]);
    if (!user) return res.redirect('/auth/login');
    const flash = req.session.flash;
    delete req.session.flash;
    res.render('recurring', {
      title: 'Recurring invoices',
      user,
      flash,
      schedules,
      frequencies: FREQUENCIES,
      canRepeat: PAID_PLANS.has(user.plan),
      money: (s) => formatMoney(s.total, resolveInvoiceCurrency(s, user)),
      noindex: true
    });
  } catch (err) {
    next(err);
  }
});

router.post('/', requireAuth, async (req, res, next) => {
  const invoiceId = String(req.body.invoice_id || '');
  if (!ID.test(invoiceId)) return res.redirect('/recurring');
  const back = `/invoices/${invoiceId}`;
  const fail = (message) => {
    req.session.flash = { type: 'error', message };
    res.redirect(back);
  };
  try {
    const user = await db.getUserById(req.session.user.id);
    if (!user) return res.redirect('/auth/login');
    if (!PAID_PLANS.has(user.plan)) return fail('Recurring invoices are part of Pro.');

    const { frequency, first_run: firstRun, end_date: endDate } = req.body;
    if (!Object.hasOwn(FREQUENCIES, frequency)) return fail('Choose how often to repeat.');
    const today = new Date().toISOString().slice(0, 10);
    if (!isIsoDate(firstRun) || firstRun < today) return fail('Choose a next date that is today or later.');
    if (endDate && (!isIsoDate(endDate) || endDate < firstRun)) return fail('The end date must be after the next date.');

    const saved = await db.saveRecurring(Number(invoiceId), user.id, {
      frequency, first_run: firstRun, end_date: endDate || null, auto_send: req.body.auto_send === '1'
    });
    if (!saved) return fail('This invoice cannot be repeated.');
    req.session.flash = { type: 'success', message: 'This invoice now repeats. You can pause or stop it at any time.' };
    res.redirect(back);
  } catch (err) {
    next(err);
  }
});

router.post('/:id/:action', requireAuth, async (req, res, next) => {
  const { id, action } = req.params;
  if (!ID.test(id) || !['pause', 'resume', 'stop'].includes(action)) return res.redirect('/recurring');
  const back = /^\/invoices\/[1-9]\d*$/.test(req.body.return_to || '') ? req.body.return_to : '/recurring';
  try {
    let message;
    if (action === 'stop') {
      if (await db.deleteRecurring(Number(id), req.session.user.id)) message = 'Stopped. Invoices already created are kept.';
    } else {
      const result = await db.setRecurringActive(Number(id), req.session.user.id, action === 'resume');
      if (result && result.error === 'ended') {
        req.session.flash = { type: 'error', message: 'This schedule has passed its end date. Set it up again from the invoice.' };
        return res.redirect(back);
      }
      if (result) message = action === 'resume' ? 'Resumed.' : 'Paused. Nothing will be sent until you resume it.';
    }
    if (message) req.session.flash = { type: 'success', message };
    res.redirect(back);
  } catch (err) {
    next(err);
  }
});

module.exports = router;

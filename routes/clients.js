const express = require('express');
const { db } = require('../db');
const { requireAuth } = require('../middleware/auth');
const { getCurrencySymbol } = require('../lib/currency');
const { summarizeClients } = require('../lib/invoice-stats');

const router = express.Router();

// Everyone the user has invoiced, built from the invoices themselves.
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

module.exports = router;

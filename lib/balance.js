'use strict';

/*
 * What is still owed on an invoice. Part payments live in `payments` and are
 * summed in invoices.amount_paid; a paid invoice owes nothing whatever its
 * recorded payments add up to, because it can be marked paid by hand.
 */
const { formatMoney } = require('./html');

const round = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const num = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

const amountPaid = (invoice) => num(invoice && invoice.amount_paid);

function balanceDue(invoice) {
  if (!invoice || invoice.status === 'paid') return 0;
  return Math.max(0, round(num(invoice.total) - amountPaid(invoice)));
}

// Money received so far, including the unrecorded rest of a paid invoice.
function amountCollected(invoice) {
  if (!invoice) return 0;
  return invoice.status === 'paid' ? Math.max(num(invoice.total), amountPaid(invoice)) : amountPaid(invoice);
}

// The amount to ask a client for: "$800.00", or "$500.00 (the balance of
// $800.00)" once they have paid part of it.
function describeDue(invoice, currency = invoice && invoice.currency) {
  const total = num(invoice && invoice.total);
  if (!amountPaid(invoice) || invoice.status === 'paid') return formatMoney(invoice && invoice.total, currency);
  return `${formatMoney(balanceDue(invoice), currency)} (the balance of ${formatMoney(total, currency)})`;
}

module.exports = { amountPaid, balanceDue, amountCollected, describeDue, round };

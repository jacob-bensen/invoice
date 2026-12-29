'use strict';

/*
 * Figures derived from a user's invoices: what a status means today, totals,
 * monthly collected revenue, and per-client summaries. Pure functions; the
 * sample invoice created at sign-up never counts.
 */

const { balanceDue, amountCollected, amountPaid, round } = require('./balance');

const amount = (invoice) => parseFloat(invoice.total) || 0;

const toDate = (value) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

// 'sent' becomes 'overdue' the day after the due date, without waiting for
// anyone to change the stored status.
function displayStatus(invoice, now = new Date()) {
  if (invoice.status !== 'sent') return invoice.status;
  const due = toDate(invoice.due_date);
  if (!due) return 'sent';
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return due < today ? 'overdue' : 'sent';
}

// Drafts are not invoiced yet, so they are in none of these totals.
function invoiceTotals(invoices) {
  const totals = { invoiced: 0, collected: 0, outstanding: 0 };
  for (const invoice of invoices) {
    if (invoice.is_seed || invoice.status === 'draft') continue;
    totals.invoiced += amount(invoice);
    totals.collected += amountCollected(invoice);
    totals.outstanding += balanceDue(invoice);
  }
  return totals;
}

// Every amount received, with its date: recorded payments, plus whatever was
// left when an invoice was marked paid by hand.
function receipts(invoices, payments = []) {
  const real = invoices.filter((i) => !i.is_seed);
  const byId = new Map(real.map((i) => [i.id, i]));
  const list = payments
    .filter((p) => byId.has(p.invoice_id))
    .map((p) => ({ amount: Number(p.amount) || 0, at: toDate(p.paid_on), invoice: byId.get(p.invoice_id) }));
  for (const invoice of real) {
    if (invoice.status !== 'paid') continue;
    const rest = round(amount(invoice) - amountPaid(invoice));
    if (rest > 0) list.push({ amount: rest, at: toDate(invoice.paid_at || invoice.updated_at), invoice });
  }
  return list;
}

// Collected revenue for each of the last `months` months, oldest first.
// Null until something has been paid in that time.
function monthlyRevenue(invoices, { now = new Date(), months = 12, payments = [] } = {}) {
  const buckets = Array.from({ length: months }, (_, i) => {
    const start = new Date(now.getFullYear(), now.getMonth() - (months - 1 - i), 1);
    return {
      key: start.getFullYear() * 12 + start.getMonth(),
      label: start.toLocaleDateString('en-US', { month: 'short' }),
      longLabel: start.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }),
      total: 0,
      count: 0
    };
  });
  const byKey = new Map(buckets.map((b) => [b.key, b]));
  for (const { amount: received, at } of receipts(invoices, payments)) {
    const bucket = at && byKey.get(at.getFullYear() * 12 + at.getMonth());
    if (!bucket) continue;
    bucket.total = round(bucket.total + received);
    bucket.count += 1;
  }
  if (!buckets.some((b) => b.count)) return null;
  const max = niceMax(Math.max(...buckets.map((b) => b.total)));
  return { months: buckets, max, total: buckets.reduce((sum, b) => sum + b.total, 0) };
}

// Rounds up to a number that reads well on an axis.
function niceMax(value) {
  if (value <= 0) return 1;
  const unit = 10 ** Math.floor(Math.log10(value));
  return [1, 2, 4, 5, 8, 10].map((n) => n * unit).find((n) => n >= value);
}

const clientKey = (invoice) => invoice.client_id
  || (invoice.client_email || invoice.client_name || '').trim().toLowerCase();

// One entry per client, most recently invoiced first. Expects invoices newest
// first, so the first one seen carries the client's current details.
// Amounts in another currency than `currency` are left out of the sums.
function summarizeClients(invoices, { now = new Date(), currency } = {}) {
  const clients = new Map();
  for (const invoice of invoices) {
    const key = clientKey(invoice);
    if (invoice.is_seed || !key) continue;
    if (!clients.has(key)) {
      clients.set(key, {
        id: invoice.client_id || null,
        name: invoice.client_name || invoice.client_email,
        email: invoice.client_email || '',
        phone: invoice.client_phone || '',
        lastInvoiceId: invoice.id,
        lastInvoicedAt: toDate(invoice.issued_date || invoice.created_at),
        invoiceCount: 0,
        invoiced: 0,
        outstanding: 0,
        overdue: false
      });
    }
    const client = clients.get(key);
    client.invoiceCount += 1;
    if (displayStatus(invoice, now) === 'overdue') client.overdue = true;
    if (invoice.status === 'draft') continue;
    if (currency && invoice.currency && invoice.currency !== currency) continue;
    client.invoiced += amount(invoice);
    client.outstanding += balanceDue(invoice);
  }
  return [...clients.values()];
}

module.exports = { displayStatus, invoiceTotals, receipts, monthlyRevenue, summarizeClients, niceMax };

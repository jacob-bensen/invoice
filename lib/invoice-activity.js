'use strict';

const { formatMoney } = require('./html');

const METHODS = {
  bank_transfer: 'bank transfer', cash: 'cash', check: 'check', card: 'card', stripe: 'card, online',
  paypal: 'PayPal', venmo: 'Venmo', zelle: 'Zelle'
};
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// What has happened to an invoice, newest first, from the dates kept on it
// and its payments. `day` entries know the date but not the time.
function invoiceActivity(invoice, payments = [], currency = invoice.currency) {
  const events = [];
  const add = (at, text, extra) => {
    const date = at ? new Date(at) : null;
    if (date && !Number.isNaN(date.getTime())) events.push({ at: date, text, ...extra });
  };
  add(invoice.created_at, 'Invoice created');
  const sentAt = invoice.sent_via_share_intent_at || invoice.sent_via_share_view_at;
  add(sentAt, 'Sent to client');
  add(invoice.first_viewed_at, 'Client opened it for the first time');
  const views = Number(invoice.view_count) || 0;
  if (views > 1) add(invoice.last_viewed_at, `Client opened it again, ${plural(views, 'time')} in all`);
  add(invoice.last_reminder_sent_at, 'Automatic reminder emailed');
  add(invoice.last_reminder_email_at, 'Reminder emailed');
  add(invoice.payment_claimed_at, 'Client says they have paid');
  for (const p of payments) {
    const how = METHODS[p.method];
    add(p.paid_on, `${formatMoney(p.amount, currency)} received${how ? ` (${how})` : ''}`, { day: true });
  }
  if (invoice.status === 'paid') add(invoice.paid_at, 'Marked as paid');
  // Something dated only by day comes after anything timed on that day.
  const rank = (e) => (e.day ? e.at.getTime() + 86399999 : e.at.getTime());
  return events.sort((a, b) => rank(b) - rank(a));
}

module.exports = { invoiceActivity, PAYMENT_LABELS: METHODS };

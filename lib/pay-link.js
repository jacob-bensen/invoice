'use strict';

/*
 * Keeps an invoice's Stripe pay link in step with what is owed. Call it
 * whenever an invoice is sent or its balance changes; it does nothing when
 * the link is already right, and never throws, because a Stripe outage must
 * not stop an invoice from being saved or sent.
 *
 * The invoice object is updated in place so the caller can go on to email it.
 */
const stripeLinks = require('./stripe-payment-link');
const { balanceDue } = require('./balance');

const PAID_PLANS = new Set(['pro', 'business', 'agency']);

// Two clients opening the same invoice at once must share one new link.
const inFlight = new Map();

// The caller may have read the invoice just before another request saved a
// link for the same amount. Use that one rather than leave two live.
async function savedLink(db, invoice, owner, due) {
  if (typeof db.getInvoiceById !== 'function') return null;
  const now = await db.getInvoiceById(invoice.id, owner.id).catch(() => null);
  if (!now || !now.payment_link_url || now.payment_link_url === invoice.payment_link_url) return null;
  if (now.payment_link_amount == null || Number(now.payment_link_amount) !== due) return null;
  const { payment_link_url, payment_link_id, payment_link_amount } = now;
  return { payment_link_url, payment_link_id, payment_link_amount };
}

async function replaceLink(db, invoice, owner, due) {
  const saved = due > 0 && await savedLink(db, invoice, owner, due);
  if (saved) return saved;
  let link = null;
  if (due > 0 && PAID_PLANS.has(owner.plan)) {
    try {
      link = await stripeLinks.createInvoicePaymentLink({ ...invoice, total: due }, owner);
    } catch (err) {
      console.error('Payment Link creation failed:', err && err.message);
    }
  }
  const usable = Boolean(link && link.url);
  if (!usable && !invoice.payment_link_url) return null;
  // With no replacement, a link for the wrong amount is still taken away.
  const next = {
    payment_link_url: usable ? link.url : null,
    payment_link_id: usable ? link.id : null,
    payment_link_amount: usable ? due : null
  };
  try {
    await db.setInvoicePaymentLink(invoice.id, owner.id, next.payment_link_url, next.payment_link_id, next.payment_link_amount);
  } catch (err) {
    console.error('Payment Link save failed:', err && err.message);
    return null;
  }
  if (invoice.payment_link_id && typeof stripeLinks.deactivatePaymentLink === 'function') {
    stripeLinks.deactivatePaymentLink(invoice.payment_link_id)
      .catch((err) => console.error('Payment Link deactivation failed:', err && err.message));
  }
  return next;
}

async function ensurePayLink(db, invoice, owner) {
  if (!invoice || !owner || invoice.is_seed) return invoice;
  const due = balanceDue(invoice);
  if (invoice.payment_link_url) {
    // A link without a recorded amount predates that column being tracked.
    const recorded = invoice.payment_link_amount;
    if (due > 0 && (recorded == null || Number(recorded) === due)) return invoice;
  } else if (due === 0 || !PAID_PLANS.has(owner.plan)) {
    return invoice;
  }

  const key = `${invoice.id}:${due}`;
  if (!inFlight.has(key)) {
    inFlight.set(key, replaceLink(db, invoice, owner, due).finally(() => inFlight.delete(key)));
  }
  return Object.assign(invoice, await inFlight.get(key));
}

module.exports = { ensurePayLink, PAID_PLANS };

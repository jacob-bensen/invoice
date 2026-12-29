'use strict';

/*
 * What follows an invoice being paid, however it was paid: the owner's
 * outbound webhook, the one-off first-payment email and the client's receipt.
 * Nothing here is awaited, so a slow or failing service cannot hold up the
 * request that settled the invoice.
 */
const { firePaidWebhook, buildPaidPayload } = require('./outbound-webhook');
const { triggerFirstPaidCelebration } = require('./celebration');
const { triggerPaidReceipt } = require('./paid-receipt');
const { PAID_PLANS } = require('./pay-link');

function announcePaid(db, invoice, owner) {
  if (!owner) return;
  if (PAID_PLANS.has(owner.plan) && owner.webhook_url) {
    firePaidWebhook(owner.webhook_url, buildPaidPayload(invoice))
      .then((r) => { if (!r.ok) console.warn(`webhook ${owner.webhook_url} failed:`, r.reason || r.status); })
      .catch((e) => console.error('Outbound webhook error:', e && e.message));
  }
  triggerFirstPaidCelebration(db, owner.id)
    .catch((e) => console.error('First-paid celebration error:', e && e.message));
  triggerPaidReceipt(db, invoice, owner)
    .catch((e) => console.error('Paid-receipt error:', e && e.message));
}

module.exports = { announcePaid };

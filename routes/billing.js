const express = require('express');
// The SDK throws when constructed without a key. The placeholder keeps the app
// bootable without Stripe configured; calls then fail and are handled per route.
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY || 'sk_not_configured');
const bcrypt = require('bcrypt');
const { db, pool } = require('../db');
const { requireAuth } = require('../middleware/auth');
const { authLimiter } = require('../middleware/rate-limit');
const { requestPasswordReset } = require('../lib/password-reset');
const { signIn } = require('../lib/sign-in');
const { isValidWebhookUrl } = require('../lib/outbound-webhook');
const { sendPaidNotificationEmail } = require('../lib/email');
const { getCompetitorPricing } = require('../lib/competitor-pricing');
const { announcePaid } = require('../lib/invoice-paid');
const { ensurePayLink } = require('../lib/pay-link');
const { creditReferrerForSubscription } = require('../lib/referral');
const {
  normalizeVenmoHandle,
  normalizeCashappHandle,
  normalizePaypalHandle,
  normalizeZelleHandle
} = require('../lib/payment-handles');
const { normalizeCurrencyCode, DEFAULT_CURRENCY } = require('../lib/currency');
const {
  sanitizePrefix: sanitizeInvoicePrefix,
  sanitizeStart: sanitizeInvoiceStart,
  PREFIX_MAX_LEN: INVOICE_PREFIX_MAX_LEN,
  START_MIN: INVOICE_START_MIN,
  START_MAX: INVOICE_START_MAX
} = require('../lib/invoice-number');


const router = express.Router();

router.get('/upgrade', requireAuth, (req, res) => {
  const flash = req.session.flash;
  delete req.session.flash;
  res.render('pricing', {
    title: 'Upgrade to Pro',
    flash,
    competitorPricing: getCompetitorPricing(),
    ogTitle: 'DecentInvoice Pro — Unlimited invoices, payment links, $12/mo',
    ogDescription: 'Upgrade to Pro for unlimited invoices, Stripe payment links, automated reminders, and custom branding. 7-day free trial, no credit card.',
    ogPath: '/billing/upgrade'
  });
});

function resolvePriceId(billingCycle) {
  const cycle = billingCycle === 'annual' ? 'annual' : 'monthly';
  if (cycle === 'annual') {
    // Fall back to monthly price if annual is not configured yet, so the
    // checkout flow never breaks for users who select annual before Master
    // has created the Stripe price.
    return {
      cycle,
      priceId: process.env.STRIPE_PRO_ANNUAL_PRICE_ID || process.env.STRIPE_PRO_PRICE_ID
    };
  }
  return { cycle, priceId: process.env.STRIPE_PRO_PRICE_ID };
}

router.post('/create-checkout', requireAuth, async (req, res) => {
  try {
    const user = await db.getUserById(req.session.user.id);
    if (!user) return res.redirect('/auth/login');
    let customerId = user.stripe_customer_id;

    if (!customerId) {
      const customer = await stripe.customers.create({
        email: user.email,
        name: user.name || user.email,
        metadata: { user_id: String(user.id) }
      });
      customerId = customer.id;
      await db.updateUser(user.id, { stripe_customer_id: customerId });
    }

    const { cycle, priceId } = resolvePriceId(req.body && req.body.billing_cycle);

    // Stripe Tax is opt-in: until Master flips STRIPE_AUTOMATIC_TAX_ENABLED in
    // production env (after activating Stripe Tax in the Dashboard), the call
    // ships with automatic_tax.enabled=false so checkout never breaks. The env
    // gate makes the deploy safe + reversible.
    const automaticTaxEnabled = process.env.STRIPE_AUTOMATIC_TAX_ENABLED === 'true';

    // Referral redemption (#50): if this user arrived via a ?ref=<code>
    // link, attach the operator-provisioned coupon so their first Pro
    // charge after the trial is 100% off. Stripe disallows
    // allow_promotion_codes alongside discounts on the same session, so we
    // surface the promo-code link only when no auto-coupon is being
    // applied — referred users trade promo-code stacking for guaranteed
    // free-month redemption.
    const attachReferralCoupon = Boolean(
      user.referrer_id && process.env.STRIPE_REFERRAL_COUPON_ID
    );

    const metadata = { billing_cycle: cycle, user_id: String(user.id) };
    if (user.referrer_id) metadata.referrer_id = String(user.referrer_id);

    const sessionParams = {
      customer: customerId,
      payment_method_types: ['card'],
      line_items: [{
        price: priceId,
        quantity: 1
      }],
      mode: 'subscription',
      // 7-day Pro trial with no card required, as every page promises. Stripe
      // Checkout asks for a card on trials by default, so both settings below
      // are needed: don't collect one, and cancel (which reaches us as
      // customer.subscription.deleted) if none was added by the end.
      payment_method_collection: 'if_required',
      subscription_data: {
        trial_period_days: 7,
        trial_settings: { end_behavior: { missing_payment_method: 'cancel' } }
      },
      // Surface a "Add promotion code" link on the Stripe Checkout page so
      // every coupon Master creates (Product Hunt PH50, AppSumo, newsletter
      // sponsorships, Agency cold-email 100%-off-first-month) is reachable.
      // Excluded when a referral coupon is auto-attached — see above.
      allow_promotion_codes: !attachReferralCoupon,
      automatic_tax: { enabled: automaticTaxEnabled },
      metadata,
      success_url: `${process.env.APP_URL}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${process.env.APP_URL}/billing/upgrade`
    };

    if (attachReferralCoupon) {
      sessionParams.discounts = [{ coupon: process.env.STRIPE_REFERRAL_COUPON_ID }];
    }

    // Stripe Tax requires a billing address for jurisdiction lookup. Auto-
    // capture address and name onto the customer record so subsequent
    // invoices and tax calculations stay consistent.
    if (automaticTaxEnabled) {
      sessionParams.customer_update = { address: 'auto', name: 'auto' };
    }

    const session = await stripe.checkout.sessions.create(sessionParams);

    res.redirect(303, session.url);
  } catch (err) {
    console.error('Stripe checkout error:', err);
    req.session.flash = { type: 'error', message: 'Could not start checkout. Please try again.' };
    res.redirect('/billing/upgrade');
  }
});

router.get('/success', requireAuth, async (req, res) => {
  req.session.flash = { type: 'success', message: 'Welcome to Pro! Unlimited invoices are now unlocked.' };
  const user = await db.getUserById(req.session.user.id);
  if (!user) return res.redirect('/auth/login');
  req.session.user = { ...req.session.user, plan: user.plan };
  res.redirect('/dashboard');
});

router.post('/switch-to-annual', requireAuth, async (req, res) => {
  try {
    const user = await db.getUserById(req.session.user.id);
    if (!user) return res.redirect('/auth/login');
    if (user.plan !== 'pro' || !user.stripe_subscription_id) {
      req.session.flash = { type: 'error', message: 'Only paying Pro subscribers can switch to annual.' };
      return res.redirect('/invoices');
    }
    if (user.billing_cycle === 'annual') {
      req.session.flash = { type: 'success', message: 'You\'re already on annual billing.' };
      return res.redirect('/invoices');
    }
    const annualPriceId = process.env.STRIPE_PRO_ANNUAL_PRICE_ID;
    if (!annualPriceId) {
      // Annual price not yet configured in Stripe — graceful fallback so the
      // CTA never produces an opaque 500. Operator action lives in
      // MASTER_ACTIONS.md ("Create annual Pro price").
      req.session.flash = { type: 'error', message: 'Annual billing is not available yet — please contact support.' };
      return res.redirect('/invoices');
    }
    const sub = await stripe.subscriptions.retrieve(user.stripe_subscription_id);
    const itemId = sub && sub.items && sub.items.data && sub.items.data[0] && sub.items.data[0].id;
    if (!itemId) {
      req.session.flash = { type: 'error', message: 'Could not locate your subscription. Please try again from the customer portal.' };
      return res.redirect('/invoices');
    }
    await stripe.subscriptions.update(user.stripe_subscription_id, {
      items: [{ id: itemId, price: annualPriceId }],
      proration_behavior: 'create_prorations'
    });
    await db.updateUser(user.id, { billing_cycle: 'annual' });
    req.session.flash = { type: 'success', message: 'Switched to annual billing — you\'ll save $45/year. Prorated credit applied.' };
    res.redirect('/invoices');
  } catch (err) {
    console.error('Switch to annual error:', err && err.message);
    req.session.flash = { type: 'error', message: 'Could not switch to annual billing. Please try again.' };
    res.redirect('/invoices');
  }
});

// #145 — Conversion-intelligence capture from the upgrade-modal "What's
// missing?" widget. Whitelists reason + source so a hostile client cannot
// pollute the table with arbitrary buckets; trims/caps message length on
// the way in (db.recordFeedbackSignal also caps at 1000 as defence-in-
// depth). Returns 200 JSON on success — the widget flips to a thanks
// state. Anonymous submissions (logged-out user on /billing/upgrade) are
// allowed; user_id stores null.
const FEEDBACK_REASONS = new Set([
  'too_expensive',
  'missing_feature',
  'not_ready',
  'still_evaluating',
  'other'
]);
const FEEDBACK_SOURCES = new Set(['upgrade-modal', 'pricing-page']);
const FEEDBACK_CYCLES = new Set(['monthly', 'annual']);

router.post('/feedback', async (req, res) => {
  try {
    const body = req.body || {};
    const source = typeof body.source === 'string' && FEEDBACK_SOURCES.has(body.source)
      ? body.source
      : 'upgrade-modal';
    const reason = typeof body.reason === 'string' && FEEDBACK_REASONS.has(body.reason)
      ? body.reason
      : null;
    const cycle = typeof body.cycle === 'string' && FEEDBACK_CYCLES.has(body.cycle)
      ? body.cycle
      : null;
    const message = typeof body.message === 'string' ? body.message : null;
    if (!reason && (!message || !message.trim())) {
      return res.status(400).json({ ok: false, error: 'missing_reason_or_message' });
    }
    const userId = req.session && req.session.user ? req.session.user.id : null;
    const row = await db.recordFeedbackSignal({
      user_id: userId,
      source,
      reason,
      message,
      cycle
    });
    res.json({ ok: true, id: row && row.id });
  } catch (err) {
    console.error('Feedback signal error:', err && err.message);
    res.status(500).json({ ok: false, error: 'server_error' });
  }
});

router.post('/portal', requireAuth, async (req, res) => {
  try {
    const user = await db.getUserById(req.session.user.id);
    if (!user) return res.redirect('/auth/login');
    if (!user.stripe_customer_id) return res.redirect('/billing/upgrade');

    const portalSession = await stripe.billingPortal.sessions.create({
      customer: user.stripe_customer_id,
      return_url: `${process.env.APP_URL}/dashboard`
    });
    res.redirect(303, portalSession.url);
  } catch (err) {
    console.error('Portal error:', err);
    res.redirect('/dashboard');
  }
});

// Stripe webhook — must use raw body
router.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];
  let event;

  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature error:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    switch (event.type) {
      // Bank debits complete first and clear days later, in their own event.
      case 'checkout.session.async_payment_succeeded':
      case 'checkout.session.completed': {
        const session = event.data.object;
        if (session.mode === 'subscription') {
          const customer = await stripe.customers.retrieve(session.customer);
          const userId = customer.metadata.user_id;
          if (userId) {
            // If the subscription started in a trial (no card required)
            // capture trial_ends_at so the dashboard can show the countdown
            // banner. Stripe gives us trial_end as Unix-seconds when present.
            const updates = {
              plan: 'pro',
              stripe_subscription_id: session.subscription
            };
            const metaCycle = session.metadata && session.metadata.billing_cycle;
            if (metaCycle === 'monthly' || metaCycle === 'annual') {
              updates.billing_cycle = metaCycle;
            }
            try {
              const sub = await stripe.subscriptions.retrieve(session.subscription);
              if (sub && sub.trial_end) {
                updates.trial_ends_at = new Date(sub.trial_end * 1000);
              } else {
                // Paid signup (no trial) — clear any prior trial countdown.
                updates.trial_ends_at = null;
              }
            } catch (e) {
              console.warn('Could not fetch subscription for trial_end:', e && e.message);
            }
            await db.updateUser(parseInt(userId, 10), updates);
            // Referral redemption (#50). Idempotent one-shot — the
            // `referral_credited_at` guard inside db.creditReferrerIfMissing
            // ensures Stripe webhook retries never grant the referrer more
            // than one free month per referred user. Errors are swallowed
            // (logged inside the helper) so a Stripe API hiccup never
            // blocks the 200-OK we owe Stripe.
            creditReferrerForSubscription(stripe, db, parseInt(userId, 10))
              .catch(e => console.error('Referral credit error:', e && e.message));
          }
        } else if (session.mode === 'payment' && session.payment_link) {
          if (session.payment_status === 'unpaid') break;
          // Recording is safe to repeat, so a failure is reported to Stripe,
          // which then delivers the event again.
          let updated;
          try {
            updated = await db.markInvoicePaidByPaymentLinkId(session.payment_link, {
              sessionId: session.id,
              amount: session.amount_total == null ? null
                : session.amount_total / (session.currency === 'jpy' ? 1 : 100),
              invoiceId: Number(session.metadata && session.metadata.invoice_id)
            });
          } catch (err) {
            console.error('Recording an invoice payment failed:', err);
            return res.status(500).json({ error: 'payment_not_recorded' });
          }
          if (!updated) {
            console.warn(`No unrecorded payment for payment_link ${session.payment_link}`);
          } else {
            const owner = await db.getUserById(updated.user_id);
            // Whatever this link charged is no longer owed.
            if (updated.payment_link_url) await ensurePayLink(db, updated, owner);
            // The "cha-ching" moment — email the freelancer the instant the
            // client's payment cleared. Fire-and-forget so a Resend outage
            // never blocks the webhook 200 response. `not_configured` is a
            // safe no-op until the Resend API key is provisioned.
            if (owner && owner.email) {
              sendPaidNotificationEmail(updated, owner)
                .then(r => {
                  if (!r.ok && r.reason !== 'not_configured') {
                    console.warn(`Paid notification to ${owner.email} failed:`, r.reason || r.error);
                  }
                })
                .catch(e => console.error('Paid notification error:', e && e.message));
            }
            if (updated.status === 'paid' && !updated.was_paid) announcePaid(db, updated, owner);
          }
        }
        break;
      }
      case 'customer.subscription.deleted': {
        const sub = event.data.object;
        const { rows } = await pool.query(
          'UPDATE users SET plan=$1, stripe_subscription_id=NULL, subscription_status=NULL WHERE stripe_subscription_id=$2',
          ['free', sub.id]
        );
        break;
      }
      case 'customer.subscription.updated': {
        const sub = event.data.object;
        // Dunning + Smart Retries: past_due and paused restrict Pro features
        // without destroying the user's subscription link, so the Customer
        // Portal can restore them the moment a retry succeeds.
        const plan = sub.status === 'active' || sub.status === 'trialing' ? 'pro' : 'free';
        await pool.query(
          'UPDATE users SET plan=$1, subscription_status=$3 WHERE stripe_subscription_id=$2',
          [plan, sub.id, sub.status]
        );
        break;
      }
    }
  } catch (err) {
    console.error('Webhook handler error:', err);
  }

  res.json({ received: true });
});

router.get('/settings', requireAuth, async (req, res) => {
  const user = await db.getUserById(req.session.user.id);
  if (!user) return res.redirect('/auth/login');
  const flash = req.session.flash;
  delete req.session.flash;
  res.render('settings', { title: 'Account Settings', user, flash, noindex: true });
});

router.post('/webhook-url', requireAuth, async (req, res) => {
  try {
    const user = await db.getUserById(req.session.user.id);
    if (!user || (user.plan !== 'pro' && user.plan !== 'agency')) {
      req.session.flash = { type: 'error', message: 'Webhooks are a Pro feature. Upgrade to enable.' };
      return res.redirect('/billing/settings');
    }
    const raw = (req.body && req.body.webhook_url) || '';
    const trimmed = String(raw).trim();
    if (trimmed.length === 0) {
      await db.updateUser(user.id, { webhook_url: null });
      req.session.flash = { type: 'success', message: 'Webhook removed.' };
      return res.redirect('/billing/settings');
    }
    if (!(await isValidWebhookUrl(trimmed))) {
      req.session.flash = { type: 'error', message: 'Webhook URL must be http(s) and point to a public host.' };
      return res.redirect('/billing/settings');
    }
    await db.updateUser(user.id, { webhook_url: trimmed });
    req.session.flash = { type: 'success', message: 'Webhook saved. We\'ll POST an event to this URL when any invoice is marked paid.' };
    res.redirect('/billing/settings');
  } catch (err) {
    console.error('Webhook URL save error:', err);
    req.session.flash = { type: 'error', message: 'Could not save webhook URL.' };
    res.redirect('/billing/settings');
  }
});

// Inline "How to pay" capture from /invoices/:id (Milestone 4 — first
// invoice sent → first payment received). Free-tier users have no Stripe
// Pay button, so the public /i/<token> share page their client opens
// shows the invoice but no payment path unless users.payment_instructions
// is set. Asking them to navigate to /billing/settings to fill it in at
// activation time is the documented drop-off — this endpoint accepts a
// single-field POST from a prompt that renders at the share moment, then
// redirects back to the originating invoice page with a success flash.
// `return_to` is hard-whitelisted against /invoices (the dashboard) and
// /invoices/<positive-int> (a single invoice page) as defence-in-depth
// against open-redirect tampering; anything else (including /admin,
// http(s)://…, //evil, /invoices/0) falls back to /billing/settings.
const PAYMENT_INSTRUCTIONS_RETURN_TO_RE = /^\/invoices(?:\/[1-9][0-9]*)?$/;

router.post('/payment-instructions', requireAuth, async (req, res) => {
  const rawReturnTo = (req.body && typeof req.body.return_to === 'string')
    ? req.body.return_to.trim() : '';
  const returnTo = PAYMENT_INSTRUCTIONS_RETURN_TO_RE.test(rawReturnTo)
    ? rawReturnTo : '/billing/settings';
  try {
    const raw = (req.body && typeof req.body.payment_instructions === 'string')
      ? req.body.payment_instructions.trim() : '';
    if (raw.length === 0) {
      req.session.flash = {
        type: 'error',
        message: 'Add at least one way clients can pay you (Venmo, Zelle, bank, etc.).'
      };
      return res.redirect(returnTo);
    }
    if (raw.length > 2000) {
      req.session.flash = {
        type: 'error',
        message: 'Payment instructions are too long (2000 character limit).'
      };
      return res.redirect(returnTo);
    }
    const updated = await db.updateUser(req.session.user.id, { payment_instructions: raw });
    if (!updated) return res.redirect('/auth/login');
    req.session.flash = {
      type: 'success',
      message: 'Saved — your client will see these payment instructions on every invoice share link.'
    };
    return res.redirect(returnTo);
  } catch (err) {
    console.error('Inline payment-instructions save error:', err && err.message);
    req.session.flash = { type: 'error', message: 'Could not save payment instructions.' };
    return res.redirect(returnTo);
  }
});

router.post('/password', requireAuth, authLimiter, async (req, res) => {
  const back = (type, message) => {
    req.session.flash = { type, message };
    res.redirect('/billing/settings#password');
  };
  const current = String(req.body.current_password || '');
  const next = String(req.body.new_password || '');
  try {
    const user = await db.getUserById(req.session.user.id);
    if (!user) return res.redirect('/auth/login');
    if (next.length < 8) return back('error', 'Password must be at least 8 characters.');
    if (!(await bcrypt.compare(current, user.password_hash))) {
      return back('error', 'That is not your current password.');
    }
    await db.updateUser(user.id, { password_hash: await bcrypt.hash(next, 12) });
    // Whoever else is signed in with the old password has to sign in again.
    await db.endSessions(user.id);
    await signIn(req, user);
    back('success', 'Password changed.');
  } catch (err) {
    console.error('Change password error:', err);
    back('error', 'Could not change your password. Please try again.');
  }
});

router.post('/password/link', requireAuth, authLimiter, async (req, res) => {
  const result = await requestPasswordReset(db, req.session.user.email);
  req.session.flash = result.sent
    ? { type: 'success', message: `We sent a link to ${req.session.user.email}.` }
    : { type: 'error', message: 'Could not send the email. Please try again later.' };
  res.redirect('/billing/settings#password');
});

router.post('/settings', requireAuth, async (req, res) => {
  try {
    const replyToRaw = (req.body.reply_to_email || '').trim();
    // Light email-shape validation. The DB column is VARCHAR(255); we also
    // reject anything that doesn't have the basic local@host structure so a
    // bad value doesn't silently land on outbound mail headers.
    let replyTo = null;
    if (replyToRaw.length > 0) {
      const ok = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(replyToRaw) && replyToRaw.length <= 255;
      if (!ok) {
        req.session.flash = { type: 'error', message: 'Reply-to email is not a valid address.' };
        return res.redirect('/billing/settings');
      }
      replyTo = replyToRaw;
    }
    // Payment instructions render verbatim on the public /i/<token> page so
    // a client opening a free-tier share link sees how to actually pay
    // (Venmo, Zelle, bank transfer, cheque, PayPal.me). 2000-char cap
    // matches typical bank-wire instructions + multiple methods listed
    // together; values over the cap are rejected rather than truncated so
    // the user never wonders why the tail of their bank details vanished.
    const payInstrRaw = (req.body.payment_instructions || '').trim();
    let payInstr = null;
    if (payInstrRaw.length > 0) {
      if (payInstrRaw.length > 2000) {
        req.session.flash = { type: 'error', message: 'Payment instructions are too long (2000 character limit).' };
        return res.redirect('/billing/settings');
      }
      payInstr = payInstrRaw;
    }
    // bcc_invoice_emails is a checkbox: present (any value) means ON,
    // absent means OFF. Browsers omit unchecked checkboxes from form
    // submissions, so a missing key is the intentional "uncheck" signal.
    const bccInvoiceEmails = Object.prototype.hasOwnProperty.call(req.body, 'bcc_invoice_emails');
    // Default invoice notes / footer prefill the notes field on every
    // newly-created invoice (advanced /new + quick /quick). 2000-char cap
    // mirrors payment_instructions. Empty → NULL so the prefill no-ops.
    const defaultNotesRaw = (req.body.default_invoice_notes || '').trim();
    let defaultNotes = null;
    if (defaultNotesRaw.length > 0) {
      if (defaultNotesRaw.length > 2000) {
        req.session.flash = { type: 'error', message: 'Default invoice notes are too long (2000 character limit).' };
        return res.redirect('/billing/settings');
      }
      defaultNotes = defaultNotesRaw;
    }
    // Tap-to-pay handles (Milestone 4). Each is run through the matching
    // normalize<X>Handle() — strips leading `@`/`$`, pulls the handle out
    // of a pasted URL ("https://venmo.com/foo" → "foo"), and validates
    // against the platform's character/length rules. A non-empty raw
    // value that fails normalization is rejected with a per-field error
    // flash so the user knows which input was bad rather than silently
    // dropping it. Empty → NULL so the public-page button just doesn't
    // render for that platform.
    function readHandle(raw, normalize, label) {
      const trimmed = (raw == null ? '' : String(raw).trim());
      if (!trimmed) return { ok: true, value: null };
      const normalized = normalize(trimmed);
      if (!normalized) {
        return { ok: false, message: `${label} handle isn't valid — check for spaces, special characters, or extra URL parts.` };
      }
      return { ok: true, value: normalized };
    }
    const venmoResult = readHandle(req.body.venmo_handle, normalizeVenmoHandle, 'Venmo');
    if (!venmoResult.ok) {
      req.session.flash = { type: 'error', message: venmoResult.message };
      return res.redirect('/billing/settings');
    }
    const cashappResult = readHandle(req.body.cashapp_handle, normalizeCashappHandle, 'Cash App');
    if (!cashappResult.ok) {
      req.session.flash = { type: 'error', message: cashappResult.message };
      return res.redirect('/billing/settings');
    }
    const paypalResult = readHandle(req.body.paypal_me_handle, normalizePaypalHandle, 'PayPal.me');
    if (!paypalResult.ok) {
      req.session.flash = { type: 'error', message: paypalResult.message };
      return res.redirect('/billing/settings');
    }
    const zelleResult = readHandle(req.body.zelle_handle, normalizeZelleHandle, 'Zelle');
    if (!zelleResult.ok) {
      // Zelle handles can be email or phone; the generic readHandle()
      // message is unhelpfully vague here, so we override with a hint.
      req.session.flash = {
        type: 'error',
        message: "Zelle handle isn't valid — enter the email address or phone number you've registered with your bank's Zelle service."
      };
      return res.redirect('/billing/settings');
    }
    // Default currency — whitelist-validated through lib/currency. Missing
    // / empty key keeps the existing stored value (so the settings form
    // doesn't have to re-submit every field on every save). An unknown
    // code rejects with a flash rather than silently falling back, so a
    // future select-tampering attempt is loud, not silent.
    let defaultCurrency;
    if (Object.prototype.hasOwnProperty.call(req.body, 'default_currency')) {
      const raw = req.body.default_currency;
      const normalized = normalizeCurrencyCode(raw);
      const rawTrim = typeof raw === 'string' ? raw.trim() : '';
      if (!rawTrim) {
        // Empty submission keeps the column NOT NULL default — never
        // writes NULL into a NOT NULL column.
        defaultCurrency = DEFAULT_CURRENCY;
      } else if (!normalized) {
        req.session.flash = { type: 'error', message: 'That currency isn’t supported yet.' };
        return res.redirect('/billing/settings');
      } else {
        defaultCurrency = normalized;
      }
    }
    // Per-user default payment-terms window in days (1-365). Drives the
    // due_date offset on POST /invoices/quick, POST /invoices/:id/duplicate,
    // and the GET /invoices/new form default. Missing/empty key keeps the
    // existing stored value (settings form doesn't have to re-submit every
    // field on every save). Out-of-range (zero, negative, fractional,
    // non-numeric, > 365) rejects with a flash and zero db.updateUser calls
    // so the user's other fields are preserved.
    let defaultPaymentTermsDays;
    if (Object.prototype.hasOwnProperty.call(req.body, 'default_payment_terms_days')) {
      const raw = req.body.default_payment_terms_days;
      const rawTrim = (raw == null ? '' : String(raw).trim());
      if (rawTrim.length === 0) {
        // Empty submission resets to the column's NOT NULL default of 30 —
        // never writes NULL into a NOT NULL column.
        defaultPaymentTermsDays = 30;
      } else if (!/^[0-9]+$/.test(rawTrim)) {
        req.session.flash = { type: 'error', message: 'Default payment terms must be a whole number of days.' };
        return res.redirect('/billing/settings');
      } else {
        const n = parseInt(rawTrim, 10);
        if (!Number.isFinite(n) || n < 1 || n > 365) {
          req.session.flash = { type: 'error', message: 'Default payment terms must be between 1 and 365 days.' };
          return res.redirect('/billing/settings');
        }
        defaultPaymentTermsDays = n;
      }
    }
    // Per-user default tax-rate percentage (0-100, up to 2 decimals). Drives
    // the pre-filled Tax % on the GET /invoices/new form so a VAT / GST /
    // sales-tax freelancer doesn't re-type the same percentage on every
    // invoice. Missing/empty key keeps the existing stored value (settings
    // form doesn't have to re-submit every field on every save). Empty
    // submission resets to 0 (NOT NULL default) — never writes NULL into a
    // NOT NULL column. Out-of-range / malformed input rejects with a flash
    // and zero db.updateUser calls so other fields are preserved.
    let defaultTaxRate;
    if (Object.prototype.hasOwnProperty.call(req.body, 'default_tax_rate')) {
      const raw = req.body.default_tax_rate;
      const rawTrim = (raw == null ? '' : String(raw).trim());
      if (rawTrim.length === 0) {
        defaultTaxRate = 0;
      } else if (!/^[0-9]+(\.[0-9]{1,2})?$/.test(rawTrim)) {
        req.session.flash = { type: 'error', message: 'Default tax rate must be a percentage from 0 to 100 (up to 2 decimal places).' };
        return res.redirect('/billing/settings');
      } else {
        const n = parseFloat(rawTrim);
        if (!Number.isFinite(n) || n < 0 || n > 100) {
          req.session.flash = { type: 'error', message: 'Default tax rate must be between 0 and 100.' };
          return res.redirect('/billing/settings');
        }
        defaultTaxRate = n;
      }
    }
    // Per-user invoice-number prefix (Milestone 3). NULL / empty ⇒
    // stored as NULL, which db.getNextInvoiceNumber resolves to the
    // historical "INV-YYYY-" default. The sanitizer enforces the
    // 20-char cap + control-char reject; if a non-empty input fails
    // sanitation we reject with a flash and zero db.updateUser calls
    // so the user's other fields are preserved (matches the pattern
    // used by every other guarded field on this route).
    let invoicePrefix;
    if (Object.prototype.hasOwnProperty.call(req.body, 'invoice_number_prefix')) {
      const raw = req.body.invoice_number_prefix;
      const trimmed = (raw == null ? '' : String(raw).trim());
      if (trimmed.length === 0) {
        invoicePrefix = null;
      } else if (trimmed.length > INVOICE_PREFIX_MAX_LEN) {
        req.session.flash = {
          type: 'error',
          message: `Invoice number prefix must be ${INVOICE_PREFIX_MAX_LEN} characters or less.`
        };
        return res.redirect('/billing/settings');
      } else {
        const cleaned = sanitizeInvoicePrefix(trimmed);
        if (!cleaned) {
          req.session.flash = {
            type: 'error',
            message: 'Invoice number prefix contains invalid characters — try letters, digits, and simple punctuation only.'
          };
          return res.redirect('/billing/settings');
        }
        invoicePrefix = cleaned;
      }
    }
    // Per-user invoice-number start (Milestone 3). Empty ⇒ reset to
    // the schema's NOT NULL DEFAULT 1 (never writes NULL). Out-of-range
    // / non-digit inputs reject with a flash and zero db.updateUser calls.
    let invoiceStart;
    if (Object.prototype.hasOwnProperty.call(req.body, 'invoice_number_start')) {
      const raw = req.body.invoice_number_start;
      const rawTrim = (raw == null ? '' : String(raw).trim());
      if (rawTrim.length === 0) {
        invoiceStart = INVOICE_START_MIN;
      } else if (!/^[0-9]+$/.test(rawTrim)) {
        req.session.flash = {
          type: 'error',
          message: 'Starting invoice number must be a whole number.'
        };
        return res.redirect('/billing/settings');
      } else {
        const cleaned = sanitizeInvoiceStart(rawTrim);
        if (cleaned == null) {
          req.session.flash = {
            type: 'error',
            message: `Starting invoice number must be between ${INVOICE_START_MIN} and ${INVOICE_START_MAX}.`
          };
          return res.redirect('/billing/settings');
        }
        invoiceStart = cleaned;
      }
    }
    const updateFields = {
      name: req.body.name,
      business_name: req.body.business_name || null,
      business_address: req.body.business_address || null,
      business_phone: req.body.business_phone || null,
      business_email: req.body.business_email || null,
      reply_to_email: replyTo,
      payment_instructions: payInstr,
      bcc_invoice_emails: bccInvoiceEmails,
      default_invoice_notes: defaultNotes,
      venmo_handle: venmoResult.value,
      cashapp_handle: cashappResult.value,
      paypal_me_handle: paypalResult.value,
      zelle_handle: zelleResult.value
    };
    if (defaultCurrency) updateFields.default_currency = defaultCurrency;
    if (defaultPaymentTermsDays != null) updateFields.default_payment_terms_days = defaultPaymentTermsDays;
    if (defaultTaxRate != null) updateFields.default_tax_rate = defaultTaxRate;
    if (invoicePrefix !== undefined) updateFields.invoice_number_prefix = invoicePrefix;
    if (invoiceStart != null) updateFields.invoice_number_start = invoiceStart;
    const updated = await db.updateUser(req.session.user.id, updateFields);
    if (!updated) return res.redirect('/auth/login');
    req.session.user = { ...req.session.user, name: updated.name };
    req.session.flash = { type: 'success', message: 'Settings saved.' };
    res.redirect('/billing/settings');
  } catch (err) {
    console.error('Settings error:', err);
    req.session.flash = { type: 'error', message: 'Could not save settings.' };
    res.redirect('/billing/settings');
  }
});

module.exports = router;

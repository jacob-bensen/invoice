const express = require('express');
const { body, validationResult } = require('express-validator');
const { db } = require('../db');
const { requireAuth } = require('../middleware/auth');
const stripePaymentLinkLib = require('../lib/stripe-payment-link');
const { ensurePayLink, PAID_PLANS } = require('../lib/pay-link');
const { amountCollected, amountPaid, balanceDue } = require('../lib/balance');
// Test stubs may omit parsePaymentMethods — fall back to card-only.
const parsePaymentMethods = stripePaymentLinkLib.parsePaymentMethods || (() => ['card']);
const { invoiceActivity, PAYMENT_LABELS } = require('../lib/invoice-activity');
const { FREQUENCIES, nextOccurrence } = require('../lib/recurrence');
const { PAYMENT_METHODS } = require('./payments');
const { announcePaid } = require('../lib/invoice-paid');
const {
  sendInvoiceEmail,
  sendInvoiceTestEmail,
  sendPaymentReminderEmail,
  sendReferralCelebrationEmail,
  buildInvoiceSubject,
  buildInvoiceHtml,
  buildInvoiceText,
  resolveReplyTo: resolveEmailReplyTo
} = require('../lib/email');
const { loadProSubscriberCount } = require('../lib/pro-subscriber-count');
const { buildReferralUrl } = require('../lib/celebration');
const { triggerFirstSentCelebration } = require('../lib/first-sent-celebration');
const { buildShareSurfaceForInvoice } = require('../lib/share-link');
const { normalizeClientPhone } = require('../lib/phone');
const { SERVICE_PRESETS } = require('../lib/service-presets');
const { resolveInvoiceCurrency, normalizeCurrencyCode, getCurrencySymbol, formatMoney, SUPPORTED_CURRENCIES } = require('../lib/currency');
const { buildPayLinks } = require('../lib/payment-handles');
const { displayStatus, monthlyRevenue } = require('../lib/invoice-stats');
const { toCsv } = require('../lib/csv');
const { buildPublicInvoiceOg, PUBLIC_INVOICE_OG_DEFAULT_DESCRIPTION } = require('../lib/public-invoice-og');

const router = express.Router();
const FREE_LIMIT = 3;

// What someone had typed into the invoice form, to put back after an error.
function formDraft(body) {
  let items = [];
  try { items = JSON.parse(body.items); } catch (_) { /* nothing usable */ }
  const text = (key) => (typeof body[key] === 'string' ? body[key] : '');
  return {
    client_name: text('client_name'),
    client_email: text('client_email'),
    client_phone: text('client_phone'),
    client_address: text('client_address'),
    invoice_number: text('invoice_number'),
    issued_date: text('issued_date'),
    due_date: text('due_date'),
    notes: text('notes'),
    tax_rate: Number(body.tax_rate) || 0,
    items: Array.isArray(items) ? items : [],
    business_name: text('business_name'),
    payment_instructions: text('payment_instructions')
  };
}

const localIso = (d) => [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');

// Extra detail on a page: worth logging when it cannot load, not worth
// losing the page over.
async function loadOptional(what, load, fallback) {
  try {
    return await load();
  } catch (err) {
    console.error(`${what} lookup failed:`, err && err.message);
    return fallback;
  }
}

// Emails the client, making sure the email carries a working Pay button.
async function emailInvoice(invoice, user) {
  await ensurePayLink(db, invoice, user);
  return sendInvoiceEmail(invoice, user);
}

const ALLOWED_INVOICE_STATUSES = ['draft', 'sent', 'paid', 'overdue'];
// Whitelist of windows the recent-revenue JSON endpoint accepts (#117). Any
// other value falls through to the default 30. Keeps the API surface small
// and predictable — the toggle UI only offers these three.
const RECENT_REVENUE_WINDOWS = [7, 30, 90];

router.get('/', requireAuth, async (req, res) => {
  try {
    const [payments, invoices, user, recentRevenue, oldestStaleDraft, oldestClientViewedUnpaid, oldestSentNotViewed, oldestOverdue, oldestPendingPaymentClaim, mostRecentlyViewed, recentClients] = await Promise.all([
      loadOptional('Payments', () => db.getPaymentsByUser(req.session.user.id), []),
      db.getInvoicesByUser(req.session.user.id),
      db.getUserById(req.session.user.id),
      loadRecentRevenueStats(req.session.user.id),
      loadOldestStaleDraft(req.session.user.id),
      loadOldestClientViewedUnpaid(req.session.user.id),
      loadOldestSentNotViewed(req.session.user.id),
      loadOldestOverdueInvoice(req.session.user.id),
      loadOldestPendingPaymentClaim(req.session.user.id),
      loadMostRecentlyViewedUnpaid(req.session.user.id),
      loadRecentClients(req.session.user.id)
    ]);
    const flash = req.session.flash;
    delete req.session.flash;
    // Refresh session plan + subscription_status so the dashboard reflects
    // any webhook-driven changes (e.g. Stripe flipping the user to past_due)
    // without forcing the user to log out and back in.
    if (user) {
      req.session.user = {
        ...req.session.user,
        plan: user.plan,
        subscription_status: user.subscription_status || null,
        invoice_count: user.invoice_count,
        trial_ends_at: user.trial_ends_at || null
      };
    }
    let days_left_in_trial = 0;
    if (user && user.trial_ends_at) {
      const ends = new Date(user.trial_ends_at).getTime();
      if (!Number.isNaN(ends)) {
        days_left_in_trial = Math.max(0, Math.ceil((ends - Date.now()) / 86400000));
      }
    }
    const onboarding = buildOnboardingState(user, invoices);
    const invoiceLimitProgress = buildInvoiceLimitProgress(user);
    const recentRevenueCard = buildRecentRevenueCard(user, recentRevenue);
    const annualUpgradePrompt = buildAnnualUpgradePrompt(user);
    const pendingQuickInvoice = buildPendingQuickInvoiceBanner(user);
    // Pro social-proof anchor (#135): fire the cached count lookup only on
    // the final-day banner render path — earlier-trial banner variants
    // don't surface this line, so a fresh-cache miss isn't worth the
    // round-trip on day-7-through-day-2.
    const socialProof = days_left_in_trial === 1
      ? await loadProSubscriberCount(db).catch(() => null)
      : null;
    const celebration = await loadCelebration(user).catch(() => null);
    const staleDraftPrompt = buildStaleDraftPrompt(user, oldestStaleDraft);
    const paymentClaimPrompt = buildPaymentClaimPrompt(user, oldestPendingPaymentClaim);
    const recentViewPrompt = buildRecentViewPrompt(user, mostRecentlyViewed, { paymentClaimPrompt });
    const clientViewedFollowupPrompt = buildClientViewedFollowupPrompt(user, oldestClientViewedUnpaid, { paymentClaimPrompt, recentViewPrompt });
    const sentNotViewedPrompt = buildSentNotViewedPrompt(user, oldestSentNotViewed);
    const overduePrompt = buildOverduePrompt(user, oldestOverdue, { clientViewedFollowupPrompt, sentNotViewedPrompt, paymentClaimPrompt });
    const firstRealInvoicePrompt = buildFirstRealInvoicePrompt(user, invoices);
    const freshDraftPrompt = buildFreshDraftPrompt(user, invoices, { staleDraftPrompt });
    const repeatClientPrompt = buildRepeatClientPrompt(invoices);
    const paymentInstructionsPrompt = buildPaymentInstructionsPrompt(user, invoices);
    const recentClientsQuickPicker = buildRecentClientsQuickPicker(user, invoices, recentClients);
    const tableFollowUpIntents = buildTableFollowUpIntents(invoices);
    const tableSendIntents = buildTableSendIntents(invoices, user);
    // Resolve the owner's default currency symbol so every money cell on the
    // dashboard (all-time totals, the recent-revenue card, every prompt's
    // total, the invoice table Amount column, the pending-quick-invoice
    // amount, the Alpine formatMoney for the toggle re-render) renders in
    // the freelancer's chosen currency rather than a hardcoded $. Falls back
    // to '$' on a missing user (defence-in-depth — the legacy zero-state
    // hero still renders correctly).
    const currency = (user && user.default_currency) ? user.default_currency : 'USD';
    const currencySymbol = getCurrencySymbol(currency);
    res.render('dashboard', { title: 'Invoices', invoices: invoices.map((i) => ({ ...i, display_status: displayStatus(i), currency_symbol: i.currency ? getCurrencySymbol(i.currency) : currencySymbol })), revenueChart: monthlyRevenue(invoices.filter((i) => !i.currency || i.currency === currency), { payments }), user, flash, days_left_in_trial, onboarding, invoiceLimitProgress, recentRevenue: recentRevenueCard, annualUpgradePrompt, socialProof, celebration, staleDraftPrompt, paymentClaimPrompt, recentViewPrompt, clientViewedFollowupPrompt, sentNotViewedPrompt, overduePrompt, firstRealInvoicePrompt, freshDraftPrompt, repeatClientPrompt, paymentInstructionsPrompt, recentClientsQuickPicker, pendingQuickInvoice, tableFollowUpIntents, tableSendIntents, currency, currencySymbol, noindex: true });
  } catch (err) {
    console.error(err);
    res.render('dashboard', {
      title: 'Invoices', invoices: [], user: req.session.user || null,
      flash: null, days_left_in_trial: 0, onboarding: null,
      invoiceLimitProgress: null, recentRevenue: null,
      annualUpgradePrompt: null, socialProof: null, celebration: null,
      staleDraftPrompt: null, paymentClaimPrompt: null,
      recentViewPrompt: null,
      clientViewedFollowupPrompt: null,
      sentNotViewedPrompt: null,
      overduePrompt: null,
      firstRealInvoicePrompt: null,
      freshDraftPrompt: null,
      repeatClientPrompt: null,
      paymentInstructionsPrompt: null,
      recentClientsQuickPicker: null,
      pendingQuickInvoice: null, tableFollowUpIntents: {}, tableSendIntents: {}, noindex: true
    });
  }
});

// Every real invoice as a spreadsheet, for bookkeeping.
router.get('/export.csv', requireAuth, async (req, res, next) => {
  try {
    const [invoices, user] = await Promise.all([
      db.getInvoicesByUser(req.session.user.id),
      db.getUserById(req.session.user.id)
    ]);
    const currency = (user && user.default_currency) || 'USD';
    // DATE columns arrive as local midnight, so read local parts.
    const day = (value) => {
      if (!value) return '';
      const d = new Date(value);
      return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
    };
    const csv = toCsv(
      ['Invoice', 'Client', 'Client email', 'Issued', 'Due', 'Paid', 'Status', 'Subtotal', 'Tax', 'Total', 'Received', 'Balance', 'Currency'],
      invoices.filter((i) => !i.is_seed).map((i) => [
        i.invoice_number, i.client_name, i.client_email, day(i.issued_date), day(i.due_date), day(i.paid_at),
        displayStatus(i), Number(i.subtotal), Number(i.tax_amount), Number(i.total),
        amountCollected(i), i.status === 'draft' ? 0 : balanceDue(i), i.currency || currency
      ])
    );
    res.set('Cache-Control', 'no-store');
    res.attachment(`invoices-${day(new Date())}.csv`).type('text/csv').send(csv);
  } catch (err) {
    next(err);
  }
});

/*
 * Resolves the user's per-user `default_payment_terms_days` setting to a
 * positive integer in [1, 365]. Three new-invoice surfaces previously
 * hardcoded `30` (POST /quick, POST /:id/duplicate, GET /new form
 * default); this helper is the single source of truth so a future
 * column-rename or range-change happens in one place. Out-of-range or
 * non-finite values silently fall back to 30 — the historical default —
 * so a corrupt DB row, a future code path that loads the user with the
 * column missing, or an EJS render with `null` user can never produce a
 * 0-day or negative-day due_date.
 */
function resolvePaymentTermsDays(user) {
  if (!user) return 30;
  const raw = user.default_payment_terms_days;
  const n = (typeof raw === 'number') ? raw : parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1 || n > 365) return 30;
  return Math.floor(n);
}

/*
 * Resolves the user's per-user `default_tax_rate` to a percentage in
 * [0, 100] for pre-filling the Tax % input on the GET /invoices/new
 * form (Milestone 2 — first dashboard re-entry → first real invoice
 * created). VAT / GST / sales-tax freelancers set this once in
 * Settings instead of retyping the same rate on every invoice. Out-
 * of-range or non-finite values silently fall back to 0 — the
 * historical default — so a corrupt DB row or legacy render without
 * a user can never produce an invoice with a negative or > 100% tax.
 */
function resolveDefaultTaxRate(user) {
  if (!user) return 0;
  const raw = user.default_tax_rate;
  const n = (typeof raw === 'number') ? raw : parseFloat(raw);
  if (!Number.isFinite(n) || n < 0 || n > 100) return 0;
  return n;
}

function buildInvoiceLimitProgress(user) {
  if (!user || user.plan !== 'free') return null;
  const used = Math.max(0, parseInt(user.invoice_count, 10) || 0);
  const max = FREE_LIMIT;
  const cappedUsed = Math.min(used, max);
  const percent = max > 0 ? Math.round((cappedUsed / max) * 100) : 0;
  const remaining = Math.max(0, max - used);
  const atLimit = used >= max;
  const nearLimit = !atLimit && remaining <= 1;
  return { used, max, percent, remaining, atLimit, nearLimit };
}

/*
 * Decides whether to render the monthly → annual upgrade banner on the
 * dashboard (#47). The prompt is the highest-LTV move on already-paying
 * customers: switching from $12/mo to $99/yr stretches retention from a
 * monthly renewal decision to an annual one, and the freelancer saves
 * $45/year — pure win-win that compounds with each customer who flips.
 *
 * Eligibility (all must hold):
 *   - user is on the Pro plan
 *   - billing_cycle is recorded as 'monthly' (set from Stripe checkout
 *     metadata when the user first subscribed)
 *   - subscription is not in a dunning state (past_due / paused) — never
 *     stack an upsell on top of "your card failed"
 *   - trial has ended OR no trial was used (we do not nudge during trial;
 *     the trial banner owns that surface)
 *   - we have a stripe_subscription_id (needed to actually update the
 *     Stripe subscription server-side)
 *
 * Returns the prompt payload (a tiny shape the EJS template renders) or
 * null when the user is ineligible.
 */
function buildAnnualUpgradePrompt(user) {
  if (!user) return null;
  if (user.plan !== 'pro') return null;
  if (user.billing_cycle !== 'monthly') return null;
  if (user.subscription_status === 'past_due' || user.subscription_status === 'paused') return null;
  if (!user.stripe_subscription_id) return null;
  if (user.trial_ends_at) {
    const ends = new Date(user.trial_ends_at).getTime();
    if (Number.isFinite(ends) && ends > Date.now()) return null;
  }
  return {
    monthlyPrice: 12,
    annualPrice: 99,
    savingsPerYear: 45
  };
}

function buildOnboardingState(user, invoices) {
  if (!user || user.onboarding_dismissed) return null;
  const list = Array.isArray(invoices) ? invoices : [];
  // Exclude the signup-seeded sample invoice (#39) from progress counting —
  // the user hasn't "created" their first invoice until they've made a real one.
  const realInvoices = list.filter((i) => !i.is_seed);
  const businessAdded = !!(user.business_name && String(user.business_name).trim());
  const invoiceCreated = realInvoices.length >= 1;
  const invoiceSent = realInvoices.some((i) => ['sent', 'paid', 'overdue'].includes(i.status));
  const invoicePaid = realInvoices.some((i) => i.status === 'paid');
  const steps = [
    { key: 'business', label: 'Add your business info', href: '/billing/settings', done: businessAdded },
    { key: 'create', label: 'Create your first invoice', href: '/invoices/new', done: invoiceCreated },
    { key: 'send', label: 'Send an invoice to a client', href: '/invoices', done: invoiceSent },
    { key: 'paid', label: 'Get paid', href: '/invoices', done: invoicePaid }
  ];
  const completed = steps.filter((s) => s.done).length;
  const allDone = completed === steps.length;
  return { steps, completed, total: steps.length, allDone };
}

/*
 * Stale-draft activation prompt — bridges the milestone-2 → milestone-3
 * step of the activation funnel ("first invoice created → first invoice
 * sent"). When the user has a real (non-seed) draft invoice sitting
 * unsent for 24+ hours, the dashboard renders a yellow banner with
 * one-click Mark-as-Sent and a deep link to the invoice. The 24-hour
 * threshold filters out same-session edits and targets the actual
 * stuck-in-draft cohort.
 */
async function loadOldestStaleDraft(userId) {
  if (!userId || typeof db.getOldestStaleDraft !== 'function') return null;
  let row;
  try {
    row = await db.getOldestStaleDraft(userId);
  } catch (err) {
    console.error('Stale draft lookup failed:', err && err.message);
    return null;
  }
  if (!row) return null;
  // Lazy-mint the public_token for legacy drafts that pre-date the eager
  // mint on POST /invoices/quick + /new. Without a token the inline share-
  // intent row can't render; this single round-trip on a cache miss keeps
  // share-intent coverage cohort-wide. Best-effort: never blocks the
  // dashboard render — the banner still surfaces with Mark-as-Sent +
  // Open-invoice when minting hiccups.
  if (!row.public_token && typeof db.getOrCreatePublicToken === 'function') {
    try {
      const token = await db.getOrCreatePublicToken(row.id, userId);
      if (token) row.public_token = token;
    } catch (err) {
      console.error('Stale draft token mint failed:', err && err.message);
    }
  }
  return row;
}

async function loadOldestClientViewedUnpaid(userId) {
  if (!userId || typeof db.getOldestClientViewedUnpaid !== 'function') return null;
  let row;
  try {
    row = await db.getOldestClientViewedUnpaid(userId);
  } catch (err) {
    console.error('Client-viewed unpaid lookup failed:', err && err.message);
    return null;
  }
  if (!row) return null;
  // Defence-in-depth lazy-mint: status='sent'/'overdue' rows almost always
  // already have a public_token (it's eager-minted on send), but a legacy row
  // predating eager-mint or a token-mint failure at send time would otherwise
  // strand the inline share-intent surface. Best-effort: never blocks the
  // dashboard — the banner still surfaces with Open-invoice + Mark-as-paid.
  if (!row.public_token && typeof db.getOrCreatePublicToken === 'function') {
    try {
      const token = await db.getOrCreatePublicToken(row.id, userId);
      if (token) row.public_token = token;
    } catch (err) {
      console.error('Client-viewed follow-up token mint failed:', err && err.message);
    }
  }
  return row;
}

async function loadMostRecentlyViewedUnpaid(userId) {
  if (!userId || typeof db.getMostRecentlyViewedUnpaid !== 'function') return null;
  try {
    return await db.getMostRecentlyViewedUnpaid(userId);
  } catch (err) {
    console.error('Recent client view lookup failed:', err && err.message);
    return null;
  }
}

async function loadOldestSentNotViewed(userId) {
  if (!userId || typeof db.getOldestSentNotViewed !== 'function') return null;
  let row;
  try {
    row = await db.getOldestSentNotViewed(userId);
  } catch (err) {
    console.error('Sent-not-viewed lookup failed:', err && err.message);
    return null;
  }
  if (!row) return null;
  // Defence-in-depth lazy-mint: sent/overdue rows almost always already carry
  // a public_token (eager-minted at create / first send), but a legacy row
  // predating eager-mint would otherwise strand the inline share-intent
  // surface. Best-effort: never blocks the dashboard — the banner still
  // surfaces with Open-invoice + Mark-as-paid on mint failure.
  if (!row.public_token && typeof db.getOrCreatePublicToken === 'function') {
    try {
      const token = await db.getOrCreatePublicToken(row.id, userId);
      if (token) row.public_token = token;
    } catch (err) {
      console.error('Sent-not-viewed token mint failed:', err && err.message);
    }
  }
  return row;
}

async function loadOldestOverdueInvoice(userId) {
  if (!userId || typeof db.getOldestOverdueInvoice !== 'function') return null;
  try {
    return await db.getOldestOverdueInvoice(userId);
  } catch (err) {
    console.error('Overdue invoice lookup failed:', err && err.message);
    return null;
  }
}

async function loadOldestPendingPaymentClaim(userId) {
  if (!userId || typeof db.getOldestPendingPaymentClaim !== 'function') return null;
  try {
    return await db.getOldestPendingPaymentClaim(userId);
  } catch (err) {
    console.error('Pending payment-claim lookup failed:', err && err.message);
    return null;
  }
}

/*
 * Persistent "Create your first real invoice" hero (Milestone 2). The
 * signup seed (#39) gives the dashboard a populated table on day-1, but
 * the soft "this is a sample" hint stops working the moment the user
 * deletes or edits the seed: the dashboard then either falls back to the
 * legacy zero-state hero (deleted case) or shows the seed-only state with
 * no strong CTA (edited case where the seed row still reads is_seed=true).
 *
 * The gate is users.invoice_count === 0 — that counter only bumps on real
 * (non-seed) createInvoice calls, so it stays at 0 throughout the entire
 * pre-first-real-invoice cohort regardless of whether the user has the
 * seed, edited it, or deleted it. We additionally guard on "no non-seed
 * row in the rendered list" as defence-in-depth against data drift (a
 * non-seed draft existing while invoice_count is still 0 means the user
 * has already started a real invoice — the hero would hijack the wrong
 * surface).
 */
function buildFirstRealInvoicePrompt(user, invoices) {
  if (!user) return null;
  const count = parseInt(user.invoice_count, 10);
  if (!Number.isFinite(count) || count > 0) return null;
  const list = Array.isArray(invoices) ? invoices : [];
  if (list.some((i) => i && !i.is_seed)) return null;
  return { hasSeed: list.some((i) => i && i.is_seed) };
}

/*
 * "Has your client opened this?" status card for /invoices/:id
 * (Milestones 3 → 4). Sits at the top of the invoice-view page for
 * sent / overdue invoices and answers the freelancer's single most
 * common on-page question: did the client actually see this yet, and
 * is it time to nudge them?
 *
 * Cohort gates:
 *   - null for draft (draft-send-banner already owns that state)
 *   - null for paid (payment received — celebration path owns it)
 *   - null for the seed sample (never really sent to a client)
 *   - null for any status outside sent / overdue (belt + braces)
 *
 * Two rendered shapes:
 *   1. `viewed: false` — status is sent/overdue but view_count is 0.
 *      The freelancer's next action is "re-share on another channel"
 *      because their first channel didn't land in front of the client.
 *      We surface sentDaysAgo derived from the best-available server
 *      timestamp (sent_via_share_view_at > sent_via_share_intent_at >
 *      updated_at) so an unopened invoice sitting for days looks
 *      obviously stale.
 *   2. `viewed: true` — view_count >= 1. We surface viewCount +
 *      first_viewed_at + last_viewed_at so the freelancer sees BOTH
 *      "did they open it" and "did they come back for a second look".
 *      Copy pivots when the client viewed multiple times — a repeat
 *      visitor is a "circling" signal, and the follow-up cluster
 *      still surfaces to convert the interest into a paid invoice.
 *
 * followUpIntents (whatsapp / sms / mailto / url) is passed through
 * from the caller when the invoice is unpaid so a one-tap channel
 * shortcut renders inline. When the intents shape is missing (mint
 * hiccup, invalid token) the card still renders with just the
 * telemetry copy — the freelancer can still click the invoice-level
 * public-share section further down the page.
 *
 * Pure — no DB, no clock read (accepts `now` for test determinism).
 */
function buildClientViewStatusCard(invoice, opts) {
  if (!invoice || typeof invoice !== 'object') return null;
  if (invoice.is_seed) return null;
  const status = typeof invoice.status === 'string' ? invoice.status : '';
  if (status !== 'sent' && status !== 'overdue') return null;
  const now = (opts && opts.now instanceof Date) ? opts.now : new Date();
  const followUpIntents = (opts && opts.followUpIntents && typeof opts.followUpIntents === 'object')
    ? opts.followUpIntents
    : null;
  const viewCountRaw = Number(invoice.view_count);
  const viewCount = Number.isFinite(viewCountRaw) && viewCountRaw > 0
    ? Math.floor(viewCountRaw)
    : 0;
  const parseTs = (v) => {
    if (!v) return null;
    const d = v instanceof Date ? v : new Date(v);
    return (d instanceof Date && Number.isFinite(d.getTime())) ? d : null;
  };
  // Best-available "we consider this invoice sent at" timestamp. The
  // atomic share-view / share-intent flips stamp these columns; a
  // manual Mark-as-Sent (or a legacy row) falls back to updated_at.
  const sentAt = parseTs(invoice.sent_via_share_view_at)
    || parseTs(invoice.sent_via_share_intent_at)
    || parseTs(invoice.updated_at);
  const sentDaysAgo = sentAt
    ? Math.max(0, Math.floor((now.getTime() - sentAt.getTime()) / 86400000))
    : null;
  if (viewCount === 0) {
    return {
      viewed: false,
      viewCount: 0,
      isOverdue: status === 'overdue',
      sentAtIso: sentAt ? sentAt.toISOString() : null,
      sentDaysAgo,
      firstViewedAtIso: null,
      lastViewedAtIso: null,
      hoursSinceLastView: null,
      followUpIntents
    };
  }
  const firstViewedAt = parseTs(invoice.first_viewed_at);
  const lastViewedAt = parseTs(invoice.last_viewed_at) || firstViewedAt;
  const hoursSinceLastView = lastViewedAt
    ? Math.max(0, Math.floor((now.getTime() - lastViewedAt.getTime()) / 3600000))
    : null;
  return {
    viewed: true,
    viewCount,
    isOverdue: status === 'overdue',
    sentAtIso: sentAt ? sentAt.toISOString() : null,
    sentDaysAgo,
    firstViewedAtIso: firstViewedAt ? firstViewedAt.toISOString() : null,
    lastViewedAtIso: lastViewedAt ? lastViewedAt.toISOString() : null,
    hoursSinceLastView,
    followUpIntents
  };
}

/*
 * "🔴 N days past due" urgency card at the top of /invoices/:id (Milestone
 * 4 — first invoice sent → first payment received). Sits above the client-
 * view-status card whenever the invoice the freelancer is looking at is
 * actually overdue: status in ('sent','overdue'), non-seed, due_date set
 * and already passed. Answers the freelancer's first on-page question the
 * moment the page loads ("how late is this?") and collapses the chase loop
 * to one tap.
 *
 * The dashboard's `overduePrompt` (buildOverduePrompt) covers ONE overdue
 * invoice at a time on the dashboard surface, chosen by ORDER BY due_date
 * ASC. A freelancer with 3 overdue invoices only sees the oldest there —
 * navigating directly to a NEWER overdue invoice from an email deep-link,
 * a bookmark, or the invoice-table row-click gets no urgency signal at all.
 * The neutral amber "hasn't been opened" client-view-status-card that
 * already renders on sent/overdue invoices communicates open-rate telemetry
 * but not the days-late count, so the freelancer's most action-relevant
 * datapoint stays invisible above the fold.
 *
 * The card carries two firm-action rows:
 *   1. A prominent "✅ Mark as Paid" form — very common path, since a lot
 *      of overdue-flip payments arrive out-of-band (bank transfer, Zelle,
 *      Venmo, cheque) and the freelancer needs to reconcile with one tap.
 *   2. A firm-tone follow-up channel cluster (WhatsApp / SMS / Email /
 *      Copy) that reuses buildFollowUpShareIntents whose body copy already
 *      appends "(now overdue)" via daysOverdue in buildShareSurfaceForInvoice.
 *
 * Cohort gates (all null):
 *   - null / non-object invoice
 *   - is_seed (the sample was never really sent)
 *   - status NOT in ('sent','overdue') (draft, paid, or any other value)
 *   - missing / unparseable due_date
 *   - due_date >= now (not yet overdue by contractual signal)
 *
 * urgencyTier is bucketed off daysPastDue so the view can pivot copy tone
 * without recomputing thresholds: 'mild' 1-3, 'moderate' 4-13,
 * 'serious' 14-29, 'severe' 30+.
 *
 * Pure — no DB, no clock read (accepts `now` for test determinism).
 */
function buildOverdueInvoiceCard(invoice, opts) {
  if (!invoice || typeof invoice !== 'object') return null;
  if (invoice.is_seed) return null;
  const status = typeof invoice.status === 'string' ? invoice.status : '';
  if (status !== 'sent' && status !== 'overdue') return null;
  if (!invoice.due_date) return null;
  const dueDate = invoice.due_date instanceof Date
    ? invoice.due_date
    : new Date(invoice.due_date);
  if (!(dueDate instanceof Date) || !Number.isFinite(dueDate.getTime())) return null;
  const now = (opts && opts.now instanceof Date) ? opts.now : new Date();
  const elapsedMs = now.getTime() - dueDate.getTime();
  if (elapsedMs <= 0) return null;
  const daysPastDue = Math.max(1, Math.floor(elapsedMs / 86400000));
  let urgencyTier = 'mild';
  if (daysPastDue >= 30) urgencyTier = 'severe';
  else if (daysPastDue >= 14) urgencyTier = 'serious';
  else if (daysPastDue >= 4) urgencyTier = 'moderate';
  const followUpIntents = (opts && opts.followUpIntents && typeof opts.followUpIntents === 'object')
    ? opts.followUpIntents
    : null;
  const clientName = typeof invoice.client_name === 'string'
    ? invoice.client_name.trim()
    : '';
  const totalNum = Number(invoice.total);
  const total = Number.isFinite(totalNum) ? totalNum : 0;
  return {
    daysPastDue,
    urgencyTier,
    dueDateIso: dueDate.toISOString(),
    clientName,
    invoiceNumber: typeof invoice.invoice_number === 'string' ? invoice.invoice_number : '',
    total,
    hasClientEmail: typeof invoice.client_email === 'string' && invoice.client_email.trim().length > 0,
    followUpIntents
  };
}

/*
 * "Paid — invoice them again" next-move card at the top of /invoices/:id
 * (Milestone 2 lever, harvested at the M4 completion moment). Sits above
 * the invoice preview card only on paid, non-seed invoices belonging to a
 * client with a real name. The dashboard's `repeatClientPrompt` already
 * covers this cohort on the dashboard surface with a narrower 7-day + no-
 * open-work filter; the invoice-view page carried nothing but the header-
 * row Duplicate buttons, which the freelancer has to hunt for above the
 * fold. This card promotes the primary next-action ("send this same
 * client their next invoice") to the top of the page at the exact moment
 * the freelancer's engagement peaks — they just got paid.
 *
 * Cohort gates (all null):
 *   - draft / sent / overdue (celebration + share flows own those)
 *   - is_seed (the sample was never really paid by anyone)
 *   - status !== 'paid' fallthrough (belt + braces on future schema drift)
 *   - missing / empty client_name (the CTA reads "invoice {Name} for the
 *     next job" — a blank name would render "invoice  for the next job")
 *   - free-tier user at the FREE_LIMIT cap (the underlying duplicate
 *     route would 302 → /invoices?limit_hit=1, so a button that is
 *     guaranteed to bounce is worse than no button at all — the free-cap
 *     upsell has its own surfaces)
 *
 * Pure — no DB, no clock read (accepts `now` for test determinism).
 */
function buildPaidNextInvoiceCard(invoice, user, opts) {
  if (!invoice || typeof invoice !== 'object') return null;
  if (!user || typeof user !== 'object') return null;
  if (invoice.is_seed) return null;
  const status = typeof invoice.status === 'string' ? invoice.status : '';
  if (status !== 'paid') return null;
  const clientName = typeof invoice.client_name === 'string'
    ? invoice.client_name.trim()
    : '';
  if (!clientName) return null;
  if (user.plan === 'free') {
    const count = parseInt(user.invoice_count, 10);
    if (Number.isFinite(count) && count >= FREE_LIMIT) return null;
  }
  const now = (opts && opts.now instanceof Date) ? opts.now : new Date();
  const parseTs = (v) => {
    if (!v) return null;
    const d = v instanceof Date ? v : new Date(v);
    return (d instanceof Date && Number.isFinite(d.getTime())) ? d : null;
  };
  // No dedicated paid_at column on invoices — updated_at is the closest
  // proxy for "when did this flip to paid" since the manual mark-paid
  // form and the Stripe webhook both bump updated_at on the flip.
  const paidAt = parseTs(invoice.updated_at);
  const paidDaysAgo = paidAt
    ? Math.max(0, Math.floor((now.getTime() - paidAt.getTime()) / 86400000))
    : null;
  const clientEmail = typeof invoice.client_email === 'string'
    ? invoice.client_email.trim()
    : '';
  const clientPhone = typeof invoice.client_phone === 'string'
    ? invoice.client_phone.trim()
    : '';
  const totalRaw = Number(invoice.total);
  return {
    clientName,
    invoiceNumber: typeof invoice.invoice_number === 'string' ? invoice.invoice_number : '',
    total: Number.isFinite(totalRaw) ? totalRaw : 0,
    paidAtIso: paidAt ? paidAt.toISOString() : null,
    paidDaysAgo,
    hasClientEmail: clientEmail.length > 0,
    hasClientPhone: clientPhone.length > 0
  };
}

/*
 * "Continue your draft invoice" banner (Milestone 2 — first dashboard
 * re-entry → first real invoice created). Surfaces on the dashboard when
 * the user has an autosaved /invoices/quick draft. The payload is the raw
 * column value from db.getUserById; we re-validate the shape here because
 * legacy/migration rows or a hand-edited DB row might not match the four
 * expected string fields. Returns null if every field is empty (UI shows
 * nothing) or if the column is null / not an object.
 */
const PENDING_QUICK_MAX_LEN = 500;
const PENDING_QUICK_AMOUNT_MAX_LEN = 32;

function normalizePendingQuickInvoiceInput(body) {
  if (!body || typeof body !== 'object') return null;
  const clamp = (v, max) => {
    if (typeof v === 'string') return v.slice(0, max);
    if (typeof v === 'number' && Number.isFinite(v)) return String(v).slice(0, max);
    return '';
  };
  const payload = {
    client_name: clamp(body.client_name, PENDING_QUICK_MAX_LEN),
    client_email: clamp(body.client_email, PENDING_QUICK_MAX_LEN),
    client_phone: clamp(body.client_phone, PENDING_QUICK_MAX_LEN),
    description: clamp(body.description, PENDING_QUICK_MAX_LEN),
    amount: clamp(body.amount, PENDING_QUICK_AMOUNT_MAX_LEN)
  };
  const allEmpty = !payload.client_name.trim()
    && !payload.client_email.trim()
    && !payload.client_phone.trim()
    && !payload.description.trim()
    && !payload.amount.trim();
  return { payload, allEmpty };
}

function readPendingQuickInvoice(user) {
  if (!user) return null;
  let raw = user.pending_quick_invoice;
  if (raw == null) return null;
  // pg returns JSONB as a parsed object by default; tolerate stringified
  // values from test stubs or legacy drivers.
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch (e) { return null; }
  }
  if (!raw || typeof raw !== 'object') return null;
  const pickStr = (v) => (typeof v === 'string' ? v : '');
  const fields = {
    client_name: pickStr(raw.client_name),
    client_email: pickStr(raw.client_email),
    client_phone: pickStr(raw.client_phone),
    description: pickStr(raw.description),
    amount: pickStr(raw.amount)
  };
  const allEmpty = !fields.client_name.trim()
    && !fields.client_email.trim()
    && !fields.client_phone.trim()
    && !fields.description.trim()
    && !fields.amount.trim();
  if (allEmpty) return null;
  return fields;
}

function buildPendingQuickInvoiceBanner(user) {
  const fields = readPendingQuickInvoice(user);
  if (!fields) return null;
  return {
    clientName: fields.client_name.trim(),
    description: fields.description.trim(),
    amount: fields.amount.trim()
  };
}

/*
 * URL-prefill for GET /invoices/quick from ?client_name=&client_email=&
 * client_phone= query params. Returns null when nothing usable is present.
 * Same clamp shape as `normalizePendingQuickInvoiceInput` for consistency
 * with the autosave contract: string-only, per-field 500-char cap. The
 * dashboard's recent-client quick-picker builds one-tap URLs off this
 * surface so a freelancer can restart the "invoice a repeat client" loop
 * without retyping name / email / phone. Description + amount are NOT
 * accepted from the query on purpose — the freelancer still writes those
 * fresh for each new job. Trimmed values with zero content in every field
 * collapse to null so a bare `/invoices/quick?client_name=%20` render
 * behaves identically to `/invoices/quick`.
 */
function readClientPrefillFromQuery(query) {
  if (!query || typeof query !== 'object') return null;
  const pickStr = (v) => {
    if (typeof v !== 'string') return '';
    return v.slice(0, PENDING_QUICK_MAX_LEN);
  };
  const fields = {
    client_name: pickStr(query.client_name),
    client_email: pickStr(query.client_email),
    client_phone: pickStr(query.client_phone),
    description: '',
    amount: ''
  };
  if (!fields.client_name.trim()
    && !fields.client_email.trim()
    && !fields.client_phone.trim()) {
    return null;
  }
  return fields;
}

/*
 * "Invoice a recent client" quick-picker card for the dashboard (Milestone
 * 2 → Milestone 3 activation compounder). Surfaces the freelancer's top
 * recent clients as one-tap chips that jump straight into /invoices/quick
 * with the client_name / client_email / client_phone pre-filled off the
 * URL — no scrolling to the Recent-clients dropdown on the form, no
 * retyping.
 *
 * Cohort gating — the card is only useful for freelancers who ALREADY
 * have real (non-seed) invoices and therefore have identified clients to
 * re-invoice. Day-zero users get the firstRealInvoicePrompt empty-state
 * instead; the seed-only cohort keeps the seed-invoice hint. Free-tier
 * users at the 3-invoice cap are excluded — the invoice-limit banner
 * owns their next-action surface, and every prefilled chip would just
 * bounce to /invoices?limit_hit=1.
 *
 * Caps: top 3 clients from the already-loaded recentClients array
 * (sourced from `db.getRecentClientsForUser` which dedupes on
 * LOWER(COALESCE(email, name))). Empty / non-string names are filtered.
 * Each entry projects the minimum fields the prefill URL carries.
 */
const RECENT_CLIENTS_PICKER_MAX = 3;

function buildRecentClientsQuickPicker(user, invoices, recentClients) {
  if (!user) return null;
  if (user.plan === 'free') {
    const count = parseInt(user.invoice_count, 10);
    if (Number.isFinite(count) && count >= FREE_LIMIT) return null;
  }
  if (!Array.isArray(invoices)) return null;
  const hasRealInvoice = invoices.some((i) => i && !i.is_seed);
  if (!hasRealInvoice) return null;
  if (!Array.isArray(recentClients)) return null;
  const clients = [];
  for (const raw of recentClients) {
    if (!raw || typeof raw !== 'object') continue;
    const name = typeof raw.client_name === 'string' ? raw.client_name.trim() : '';
    if (!name) continue;
    const email = typeof raw.client_email === 'string' ? raw.client_email.trim() : '';
    const phone = typeof raw.client_phone === 'string' ? raw.client_phone.trim() : '';
    clients.push({ name, email, phone });
    if (clients.length >= RECENT_CLIENTS_PICKER_MAX) break;
  }
  if (clients.length === 0) return null;
  return { clients };
}

// Direct-email-send eligibility for a draft. Pro/Agency users with a
// non-empty client_email on the draft can fire POST /:id/email-client
// directly from the dashboard prompt — no mailto: roundtrip, no /:id
// nav step. Free users keep the existing mailto: share-intent fallback
// (and the Pro upsell surfaces own the upgrade story). Mirrors the
// gating on the draft-send-banner at /invoices/:id.
function buildDraftDirectEmail(user, draft) {
  if (!user || !draft) return { directEmail: false, clientEmail: '' };
  const plan = (user.plan != null) ? String(user.plan) : '';
  const ce = draft.client_email;
  const rawEmail = (ce != null) ? String(ce).trim() : '';
  const directEmail = ['pro', 'business', 'agency'].includes(plan) && rawEmail.length > 0;
  return { directEmail, clientEmail: rawEmail };
}

function buildStaleDraftPrompt(user, draft) {
  if (!user || !draft || draft.id == null) return null;
  const createdMs = draft.created_at ? new Date(draft.created_at).getTime() : NaN;
  const hoursOld = Number.isFinite(createdMs)
    ? Math.max(0, Math.floor((Date.now() - createdMs) / 3600000))
    : 0;
  // Inline share-intent surface — mirrors freshDraftPrompt. The stale-draft
  // cohort (24h+ old) is named in PLAN.md as the activation funnel's biggest
  // single drop-off; collapsing the chase to a one-tap WhatsApp/SMS/Email/Copy
  // from the dashboard banner removes the dashboard prompt → /:id → share
  // navigation step. Each tap fires POST /share-intent which atomically
  // flips draft → sent. shareIntents (not followUpIntents): the draft has
  // never been sent, so the body reads "here's invoice X" not "just checking
  // in". Silently null when no public_token (loader couldn't mint) so the
  // existing Mark-as-Sent / Open-invoice CTAs remain the fallback.
  let shareIntents = null;
  const surface = draft.public_token ? buildShareSurfaceForInvoice(draft) : null;
  if (surface && surface.shareIntents && surface.url) {
    shareIntents = {
      whatsapp: surface.shareIntents.whatsapp,
      sms: surface.shareIntents.sms,
      mailto: surface.shareIntents.mailto,
      url: surface.url
    };
  }
  const { directEmail, clientEmail } = buildDraftDirectEmail(user, draft);
  return {
    id: draft.id,
    invoiceNumber: draft.invoice_number || '',
    clientName: draft.client_name || '',
    total: Number(draft.total) || 0,
    hoursOld,
    shareIntents,
    directEmail,
    clientEmail
  };
}

/*
 * Fresh-draft "send your invoice" momentum prompt — closes the 0–24h window
 * between a brand-new user creating their first invoice and the
 * stale-draft prompt / stale-draft email firing at 24h. The cohort: a user
 * who has NEVER sent an invoice (`users.first_sent_at IS NULL`) and has a
 * non-seed draft created in the last `FRESH_DRAFT_MAX_AGE_HOURS` hours.
 * They just made their first invoice ever; without this prompt, the
 * dashboard surfaces it only as a row in the invoice table — no momentum
 * push toward the share action that completes Milestone 3.
 *
 * Pure-JS derivation: we already loaded the full invoices list and the
 * user row, so no extra DB call. We pick the MOST RECENTLY created
 * eligible draft (newest first) — that's the one the user just clicked
 * away from, peak attention. The `staleDraftPrompt` suppression keeps the
 * dashboard from rendering two "send your draft" banners when the user
 * has both an old and a new unsent draft (rare, but possible if they
 * created a draft yesterday and another one this morning); the older
 * stale-draft prompt wins because the older draft is the stronger signal
 * of a stuck-in-draft pattern.
 */
const FRESH_DRAFT_MAX_AGE_HOURS = 24;

function buildFreshDraftPrompt(user, invoices, otherPrompts) {
  if (!user) return null;
  if (user.first_sent_at) return null;
  if (otherPrompts && otherPrompts.staleDraftPrompt) return null;
  const list = Array.isArray(invoices) ? invoices : [];
  const cutoffMs = Date.now() - FRESH_DRAFT_MAX_AGE_HOURS * 3600000;
  let best = null;
  let bestMs = -Infinity;
  for (const inv of list) {
    if (!inv || inv.id == null) continue;
    if (inv.status !== 'draft') continue;
    if (inv.is_seed) continue;
    const createdMs = inv.created_at ? new Date(inv.created_at).getTime() : NaN;
    if (!Number.isFinite(createdMs)) continue;
    if (createdMs < cutoffMs) continue;
    if (createdMs > bestMs) {
      best = inv;
      bestMs = createdMs;
    }
  }
  if (!best) return null;
  const ageMinutes = Math.max(0, Math.floor((Date.now() - bestMs) / 60000));
  // Inline share-intent surface — when the draft already carries a
  // public_token (eagerly minted at create time on POST /quick + POST /new),
  // surface one-tap WhatsApp/SMS/Copy buttons directly in the dashboard
  // prompt. Collapses the activation step from
  //   dashboard prompt → /invoices/:id → share button
  // into a single tap. The buttons fire POST /invoices/:id/share-intent which
  // atomically flips status to 'sent'. When the draft has no token yet
  // (transient mint failure, legacy row pre-dating eager mint), shareIntents
  // stays null and the view falls back to the "Open & send" deep-link.
  let shareIntents = null;
  const surface = best.public_token ? buildShareSurfaceForInvoice(best) : null;
  if (surface && surface.shareIntents && surface.url) {
    shareIntents = {
      whatsapp: surface.shareIntents.whatsapp,
      sms: surface.shareIntents.sms,
      mailto: surface.shareIntents.mailto,
      url: surface.url
    };
  }
  const { directEmail, clientEmail } = buildDraftDirectEmail(user, best);
  return {
    id: best.id,
    invoiceNumber: best.invoice_number || '',
    clientName: best.client_name || '',
    total: Number(best.total) - amountPaid(best) || 0,
    ageMinutes,
    shareIntents,
    directEmail,
    clientEmail
  };
}

/*
 * Live-view prompt (Milestone 4 — first invoice sent → first payment
 * received). When an unpaid invoice was viewed by the client within the
 * last `RECENT_VIEW_WINDOW_MINUTES`, surface a "your client is looking at
 * this RIGHT NOW" banner with one-tap follow-up share intents (WhatsApp /
 * SMS / Copy). This is the single highest payment-intent signal we can
 * surface — the client is actively considering the invoice at this very
 * moment, and a polite check-in nudge while the page is still in their
 * head converts disproportionately well versus the 48h-stale follow-up.
 *
 * Differentiation from `clientViewedFollowupPrompt`:
 *   - recent: last_viewed_at within 60min → "live now" framing, minutes-ago
 *   - 48h follow-up: first_viewed_at 48h+ ago → "days ago" framing
 * These cover non-overlapping moments. When a single invoice falls into
 * both windows (client viewed 5 days ago AND just now), the recent prompt
 * wins via the suppression contract in buildClientViewedFollowupPrompt.
 *
 * Suppression contract:
 *   - paymentClaimPrompt on the same invoice wins (client says they paid
 *     is a stronger, more action-specific signal than just-looking).
 *
 * Inline follow-up share intents (WhatsApp/SMS/Copy) are derived from the
 * invoice's public_token via lib/share-link.buildShareSurfaceForInvoice,
 * exactly mirroring the freshDraftPrompt share-intent surface. The body
 * shape reads as a polite check-in ("just checking in on invoice X"), not
 * as a first-send introduction — the client has already seen it.
 *
 * Empty client_name falls back to "Your client" in the view layer.
 */
const RECENT_VIEW_WINDOW_MINUTES = 60;

function buildRecentViewPrompt(user, invoice, otherPrompts) {
  if (!user || !invoice || invoice.id == null) return null;
  if (!invoice.last_viewed_at) return null;
  const viewedMs = new Date(invoice.last_viewed_at).getTime();
  if (!Number.isFinite(viewedMs)) return null;
  // Defence-in-depth: SQL already filters within-window, but a stale row
  // (clock skew, replication lag) must not paint the banner as "live".
  const elapsedMs = Math.max(0, Date.now() - viewedMs);
  if (elapsedMs > RECENT_VIEW_WINDOW_MINUTES * 60000) return null;
  const others = otherPrompts || {};
  if (others.paymentClaimPrompt && others.paymentClaimPrompt.id != null
      && String(others.paymentClaimPrompt.id) === String(invoice.id)) {
    return null;
  }
  const minutesAgo = Math.max(0, Math.floor(elapsedMs / 60000));
  const viewCount = Math.max(1, parseInt(invoice.view_count, 10) || 1);
  // Derive the follow-up share-intent surface from the public_token. When
  // the token is missing or syntactically bad (legacy row, pre-mint), the
  // surface returns null and the view falls back cleanly to a deep-link.
  let followUpIntents = null;
  const surface = invoice.public_token
    ? buildShareSurfaceForInvoice(invoice)
    : null;
  if (surface && surface.followUpIntents && surface.url) {
    followUpIntents = Object.assign({}, surface.followUpIntents, { url: surface.url });
  }
  return {
    id: invoice.id,
    invoiceNumber: invoice.invoice_number || '',
    clientName: invoice.client_name || '',
    total: Number(invoice.total) - amountPaid(invoice) || 0,
    minutesAgo,
    viewCount,
    status: invoice.status || 'sent',
    followUpIntents
  };
}

/*
 * In-app dashboard analog of the 48h client-viewed-followup email cron.
 * When the freelancer returns to the dashboard and has at least one
 * sent/overdue invoice the client opened 48h+ ago, surface a single
 * prompt deep-linking back to the invoice (where the share-intent buttons
 * + mark-as-paid live). days/hours since view is rendered as a soft
 * "X days ago" anchor — exact same framing as the email body.
 *
 * Single banner at a time (LIMIT 1 in the SQL) — the oldest viewed
 * invoice surfaces first, peak conversion-likelihood ordering. Empty
 * client_name falls back to "your client" so the banner copy stays
 * grammatical without a name; null first_viewed_at short-circuits to
 * null (SQL guarantees this never happens but defence-in-depth).
 */
function buildClientViewedFollowupPrompt(user, invoice, otherPrompts) {
  if (!user || !invoice || invoice.id == null) return null;
  if (!invoice.first_viewed_at) return null;
  const viewedMs = new Date(invoice.first_viewed_at).getTime();
  if (!Number.isFinite(viewedMs)) return null;
  // Suppress when paymentClaimPrompt already targets the same invoice id.
  // The payment-claim banner is more action-specific (the client already
  // claimed they paid) and converts higher — let it own the surface.
  const others = otherPrompts || {};
  if (others.paymentClaimPrompt && others.paymentClaimPrompt.id != null
      && String(others.paymentClaimPrompt.id) === String(invoice.id)) {
    return null;
  }
  // Suppress when recentViewPrompt is firing on the same invoice — the live
  // "client viewed in the last hour" signal owns the surface (much stronger
  // payment-intent signal than the 48h+ historical follow-up).
  if (others.recentViewPrompt && others.recentViewPrompt.id != null
      && String(others.recentViewPrompt.id) === String(invoice.id)) {
    return null;
  }
  const elapsedMs = Math.max(0, Date.now() - viewedMs);
  const daysAgo = Math.max(1, Math.floor(elapsedMs / 86400000));
  const hoursAgo = Math.max(1, Math.floor(elapsedMs / 3600000));
  const viewCount = Math.max(1, parseInt(invoice.view_count, 10) || 1);
  // Derive inline follow-up share-intents from the public_token. Mirrors the
  // recentViewPrompt / overduePrompt pattern: collapses "open invoice → tap
  // share" into a single dashboard tap. followUpIntents (not shareIntents):
  // the invoice has been sent AND viewed, so the body reads as a polite
  // check-in ("just checking in on invoice X") rather than a first-send
  // ("here's invoice X"). Silently null when no public_token (legacy row,
  // lazy-mint failed) so the surface degrades cleanly to the existing CTA.
  let followUpIntents = null;
  const surface = invoice.public_token
    ? buildShareSurfaceForInvoice(invoice)
    : null;
  if (surface && surface.followUpIntents && surface.url) {
    followUpIntents = Object.assign({}, surface.followUpIntents, { url: surface.url });
  }
  return {
    id: invoice.id,
    invoiceNumber: invoice.invoice_number || '',
    clientName: invoice.client_name || '',
    total: Number(invoice.total) - amountPaid(invoice) || 0,
    daysAgo,
    hoursAgo,
    viewCount,
    status: invoice.status || 'sent',
    followUpIntents
  };
}

/*
 * Silent-failure cohort: the freelancer shared an invoice via WhatsApp /
 * SMS / Email / Copy / Native at least 72h ago, but the client has never
 * opened the public link (`first_viewed_at IS NULL`). The share channel
 * itself failed — stale contact, spam-foldered, bounced, link mistyped on
 * paste. In-app analog of jobs/sent-not-viewed-nudge.js (the 72h email
 * cron): closes the gap between cron firings and gives the freelancer an
 * immediate "try another channel" surface the moment they return to the
 * dashboard. Empty client_name falls back to "Your client" in the view.
 * Anchored on sent_via_share_intent_at — the only unambiguous "I sent
 * this" stamp — so manual Mark-as-Sent invoices never fire this prompt.
 */
function buildSentNotViewedPrompt(user, invoice) {
  if (!user || !invoice || invoice.id == null) return null;
  if (!invoice.sent_via_share_intent_at) return null;
  const sentMs = new Date(invoice.sent_via_share_intent_at).getTime();
  if (!Number.isFinite(sentMs)) return null;
  const elapsedMs = Math.max(0, Date.now() - sentMs);
  const daysAgo = Math.max(1, Math.floor(elapsedMs / 86400000));
  const hoursAgo = Math.max(1, Math.floor(elapsedMs / 3600000));
  // shareIntents (NOT followUpIntents): the client never opened the link
  // (first_viewed_at IS NULL is the cohort filter), so a "checking in" body
  // would feel off. The freelancer is re-sending on a fresh channel because
  // the first attempt landed in spam / had a typo'd contact / wrong number;
  // the first-send "here's invoice X — view it here" body is the right shape.
  // Silently null when no public_token (loader couldn't mint) so the existing
  // Open-invoice / Mark-as-paid CTAs remain the fallback.
  let shareIntents = null;
  const surface = invoice.public_token ? buildShareSurfaceForInvoice(invoice) : null;
  if (surface && surface.shareIntents && surface.url) {
    shareIntents = {
      whatsapp: surface.shareIntents.whatsapp,
      sms: surface.shareIntents.sms,
      mailto: surface.shareIntents.mailto,
      url: surface.url
    };
  }
  return {
    id: invoice.id,
    invoiceNumber: invoice.invoice_number || '',
    clientName: invoice.client_name || '',
    total: Number(invoice.total) - amountPaid(invoice) || 0,
    daysAgo,
    hoursAgo,
    status: invoice.status || 'sent',
    shareIntents
  };
}

/*
 * Highest-converting Milestone 4 cohort: the client already clicked
 * "I've sent payment" on the public /i/<token> share page (routes/share.js
 * → db.recordPaymentClaim), so the row carries `payment_claimed_at`. The
 * freelancer's remaining step is to verify the funds landed and flip the
 * invoice to status='paid' — which fires the entire downstream conversion
 * stack (first-paid celebration, referral CTA, annual-upgrade prompt,
 * activation-funnel "got paid" stage). The existing surface today is a
 * small amber row badge inside the dashboard invoice table that's easy to
 * miss, plus a fire-and-forget Resend email back to the freelancer that
 * can be eaten by an API outage. The banner makes the claim the first
 * thing the freelancer sees on their next dashboard load.
 *
 * Method whitelist mirrors PAYMENT_CLAIM_METHODS in routes/share.js
 * (cash|check|venmo|zelle|bank_transfer|paypal|other). Anything else
 * coerces to 'other' so a deprecated method on an old row still renders
 * the banner with a sensible label.
 */
const CLAIM_METHOD_LABELS = {
  cash: 'Cash',
  check: 'Cheque',
  venmo: 'Venmo',
  zelle: 'Zelle',
  bank_transfer: 'Bank transfer',
  paypal: 'PayPal',
  other: 'Other'
};

function buildPaymentClaimPrompt(user, invoice) {
  if (!user || !invoice || invoice.id == null) return null;
  if (!invoice.payment_claimed_at) return null;
  // Defence-in-depth: the SQL already filters status<>'paid', but if a
  // caller passes a paid row directly to the builder, suppress.
  if (invoice.status === 'paid') return null;
  const claimedMs = new Date(invoice.payment_claimed_at).getTime();
  if (!Number.isFinite(claimedMs)) return null;
  const elapsedMs = Math.max(0, Date.now() - claimedMs);
  const hoursAgo = Math.max(0, Math.floor(elapsedMs / 3600000));
  const daysAgo = Math.max(0, Math.floor(elapsedMs / 86400000));
  const rawMethod = invoice.payment_claim_method
    ? String(invoice.payment_claim_method).trim().toLowerCase()
    : '';
  const method = CLAIM_METHOD_LABELS[rawMethod] ? rawMethod : 'other';
  const methodLabel = CLAIM_METHOD_LABELS[method];
  const reference = (typeof invoice.payment_claim_reference === 'string'
    ? invoice.payment_claim_reference.trim()
    : '') || null;
  const note = (typeof invoice.payment_claim_note === 'string'
    ? invoice.payment_claim_note.trim()
    : '') || null;
  return {
    id: invoice.id,
    invoiceNumber: invoice.invoice_number || '',
    clientName: invoice.client_name || '',
    total: Number(invoice.total) - amountPaid(invoice) || 0,
    method,
    methodLabel,
    reference,
    note,
    hoursAgo,
    daysAgo,
    status: invoice.status || 'sent'
  };
}

/*
 * In-app dashboard analog of the daily overdue-freelancer-digest email cron.
 * Surfaces the user's single oldest sent/overdue invoice whose due_date has
 * passed. Anchors on the contract signal (past due_date) so it catches the
 * cohort the other two M4 prompts miss: manually Mark-as-Sent invoices
 * (no share-intent stamp), /:id/email-client sends (no share-intent stamp),
 * and invoices viewed <48h ago but already past their due_date.
 *
 * Suppression: if the OTHER M4 prompts (clientViewedFollowup, sentNotViewed)
 * already target the same invoice id, we collapse to one banner — the
 * existing prompt copy is more action-specific. This avoids stacking three
 * red/orange/emerald banners on the same invoice. The overdue prompt only
 * fires when it would surface a DIFFERENT invoice than the other two.
 */
/*
 * Repeat-client prompt — surfaces on the dashboard when the user has a
 * recently-paid invoice (status='paid', updated_at within the last 7 days)
 * AND the same client has no currently-open invoice (no draft/sent/overdue
 * row with a case-insensitive matching client_name). One prompt at a time:
 * the single most-recent qualifying paid invoice. CTA POSTs to the existing
 * /invoices/:id/duplicate route — the user lands on /edit on a fresh draft
 * pre-filled with the client + items, reviews, and sends.
 *
 * Why this advances the Primary Objective: every new draft created from
 * this prompt re-enters the full create→sent→paid funnel — multiplying
 * the activation events per signup. A freelancer who just got paid is in
 * the exact moment the client relationship is fresh (next retainer cycle,
 * next phase deposit, follow-up project), and the next invoice converts
 * at the highest rate. This turns a one-shot paid moment into recurring
 * revenue without requiring a full recurring-invoices feature.
 *
 * The "no open invoice for same client" gate avoids prompting to invoice
 * a client who already has work in flight (we'd be racing the user's
 * current draft / overdue / sent flow). Name match is case-insensitive
 * trim — same normalization the recent-clients widget already applies.
 *
 * updated_at as the "paid recency" signal: the schema doesn't have a
 * per-invoice paid_at column, but updated_at gets bumped on every status
 * change, including the sent→paid flip. The false-positive case (paid
 * 30 days ago, edited 5 days ago) is harmless — the prompt is non-
 * destructive; the user reviews the duplicate before sending.
 */
/*
 * Free-tier payment-instructions dashboard prompt (Milestone 4 — first
 * invoice sent → first payment received). Free users have no Stripe Pay
 * button on the public /i/<token> share page, so a client opening the
 * share link can only pay if users.payment_instructions has been filled
 * in. The /invoices/:id inline capture (shipped earlier) only surfaces
 * when the freelancer is on the invoice page itself; a freelancer who
 * sent invoice X via the dashboard share-intent row and then returns to
 * /invoices via a magic-link email never gets a chance to fix the gap —
 * meanwhile their client opens the share link, sees no payment path,
 * and silently bounces. This dashboard-level prompt fires whenever a
 * free user with no payment_instructions has at least one sent or
 * overdue (still unpaid) invoice: the cohort where the gap is actively
 * costing payments. Setting the value once flows through to every
 * existing share link automatically (owner_payment_instructions is a
 * JOIN onto users.payment_instructions — no per-invoice backfill is
 * needed). Pro and Agency users are excluded — they have the Stripe Pay
 * button and the upgrade story owns the "make payment easy" surface.
 */
function buildPaymentInstructionsPrompt(user, invoices) {
  if (!user) return null;
  if (user.plan !== 'free') return null;
  const existing = user.payment_instructions;
  if (typeof existing === 'string' && existing.trim().length > 0) return null;
  if (existing != null && typeof existing !== 'string') return null;
  if (!Array.isArray(invoices)) return null;
  let unpaidCount = 0;
  for (const inv of invoices) {
    if (!inv) continue;
    if (inv.is_seed) continue;
    if (inv.status !== 'sent' && inv.status !== 'overdue') continue;
    unpaidCount++;
  }
  if (unpaidCount === 0) return null;
  return { unpaidCount };
}

function buildRepeatClientPrompt(invoices, opts) {
  if (!Array.isArray(invoices)) return null;
  const now = (opts && Number.isFinite(opts.now)) ? opts.now : Date.now();
  const windowMs = 7 * 86400000;
  const real = invoices.filter((i) => i && !i.is_seed);
  const normalizeName = (s) =>
    typeof s === 'string' ? s.trim().toLowerCase() : '';
  const openClientNames = new Set();
  for (const inv of real) {
    if (inv.status === 'draft' || inv.status === 'sent' || inv.status === 'overdue') {
      const key = normalizeName(inv.client_name);
      if (key) openClientNames.add(key);
    }
  }
  let best = null;
  let bestMs = -Infinity;
  for (const inv of real) {
    if (inv.status !== 'paid') continue;
    if (inv.id == null) continue;
    const nameKey = normalizeName(inv.client_name);
    if (!nameKey) continue;
    if (openClientNames.has(nameKey)) continue;
    const stampedMs = inv.updated_at ? new Date(inv.updated_at).getTime() : NaN;
    if (!Number.isFinite(stampedMs)) continue;
    const ageMs = now - stampedMs;
    if (ageMs < 0) continue;
    if (ageMs > windowMs) continue;
    if (stampedMs > bestMs) {
      bestMs = stampedMs;
      best = inv;
    }
  }
  if (!best) return null;
  const daysAgo = Math.max(0, Math.floor((now - bestMs) / 86400000));
  return {
    sourceId: best.id,
    invoiceNumber: best.invoice_number || '',
    clientName: (best.client_name || '').trim(),
    total: Number(best.total) - amountPaid(best) || 0,
    daysAgo
  };
}

/*
 * Per-row "Send reminder" follow-up surface for the dashboard invoices table
 * (Milestone 4 — first invoice sent → first payment received). The existing
 * prompt banners (recentViewPrompt / clientViewedFollowupPrompt /
 * sentNotViewedPrompt / overduePrompt) each surface ONE invoice at a time —
 * the oldest qualifying row in each cohort. A freelancer with multiple open
 * unpaid invoices only gets a single banner-driven retry; the rest of the
 * unpaid list sits in the table with no inline action, forcing a nav into
 * /invoices/:id to reach the share-intent buttons.
 *
 * This helper produces a `{ [invoiceId]: { url, followUpIntents } }` map
 * keyed by invoice id, populated only for rows that:
 *   - are real (not is_seed),
 *   - sit in status 'sent' or 'overdue' (drafts have their own prompt path;
 *     paid rows don't need follow-up),
 *   - have no payment_claimed_at (the client says they paid — verify the
 *     deposit and mark-paid, don't nudge),
 *   - carry a valid public_token (we don't lazy-mint here — that's the
 *     responsibility of the per-prompt loaders; rows without a token render
 *     no reminder cluster but still navigate-on-click to /:id where the
 *     full share surface is available).
 *
 * `now` is injected for deterministic daysOverdue computation in tests.
 */
function buildTableFollowUpIntents(invoices, opts) {
  if (!Array.isArray(invoices)) return {};
  const now = (opts && opts.now instanceof Date) ? opts.now : new Date();
  const result = {};
  for (const inv of invoices) {
    if (!inv || inv.id == null) continue;
    if (inv.is_seed) continue;
    if (inv.status !== 'sent' && inv.status !== 'overdue') continue;
    if (inv.payment_claimed_at) continue;
    if (!inv.public_token) continue;
    const surface = buildShareSurfaceForInvoice(inv, { now });
    if (!surface || !surface.followUpIntents || !surface.url) continue;
    result[String(inv.id)] = {
      url: surface.url,
      followUpIntents: Object.assign({}, surface.followUpIntents, { url: surface.url })
    };
  }
  return result;
}

/*
 * Per-row send cluster for DRAFT rows on the dashboard invoices table
 * (Milestone 3 — first invoice created → first invoice sent, named in
 * PLAN.md as the funnel's biggest single drop-off).
 *
 * Counterpart to buildTableFollowUpIntents: that helper covers sent/overdue
 * rows, this one covers drafts. The existing draft banners (freshDraftPrompt
 * / staleDraftPrompt) each surface exactly ONE draft — the newest fresh one
 * or the oldest stale one — so a freelancer sitting on three unsent drafts
 * can only reach one of them in a tap and has to navigate into
 * /invoices/:id for the rest. This map lets the table render the same
 * one-tap send surface on every qualifying draft row.
 *
 * A row qualifies when it is a real (non-seed) draft carrying a valid
 * public_token. `shareIntents` (not followUpIntents) is the right body copy:
 * the draft has never been sent, so the message reads "here's invoice X",
 * not "just checking in". `directEmail` / `clientEmail` come from the same
 * buildDraftDirectEmail gate the draft banners use, so Pro/Agency rows with
 * a client email get the server-side send button and everyone else gets the
 * mailto: fallback.
 */
function buildTableSendIntents(invoices, user) {
  if (!Array.isArray(invoices)) return {};
  const result = {};
  for (const inv of invoices) {
    if (!inv || inv.id == null) continue;
    if (inv.is_seed) continue;
    if (inv.status !== 'draft') continue;
    if (!inv.public_token) continue;
    const surface = buildShareSurfaceForInvoice(inv);
    if (!surface || !surface.shareIntents || !surface.url) continue;
    const { directEmail, clientEmail } = buildDraftDirectEmail(user, inv);
    result[String(inv.id)] = {
      url: surface.url,
      shareIntents: Object.assign({}, surface.shareIntents, { url: surface.url }),
      directEmail,
      clientEmail
    };
  }
  return result;
}

function buildOverduePrompt(user, invoice, otherPrompts) {
  if (!user || !invoice || invoice.id == null) return null;
  if (!invoice.due_date) return null;
  const dueMs = new Date(invoice.due_date).getTime();
  if (!Number.isFinite(dueMs)) return null;
  const others = otherPrompts || {};
  const suppressIds = new Set();
  if (others.clientViewedFollowupPrompt && others.clientViewedFollowupPrompt.id != null) {
    suppressIds.add(String(others.clientViewedFollowupPrompt.id));
  }
  if (others.sentNotViewedPrompt && others.sentNotViewedPrompt.id != null) {
    suppressIds.add(String(others.sentNotViewedPrompt.id));
  }
  if (others.paymentClaimPrompt && others.paymentClaimPrompt.id != null) {
    suppressIds.add(String(others.paymentClaimPrompt.id));
  }
  if (suppressIds.has(String(invoice.id))) return null;
  const elapsedMs = Math.max(0, Date.now() - dueMs);
  const daysPastDue = Math.max(1, Math.floor(elapsedMs / 86400000));
  // Inline follow-up share-intent surface — mirrors freshDraftPrompt +
  // recentViewPrompt. Collapses the chase loop from
  //   overdue prompt → /invoices/:id → share button → message
  // into a single tap. The body copy from buildFollowUpShareIntents already
  // appends "(now overdue)" via the daysOverdue computation in
  // buildShareSurfaceForInvoice, so the WhatsApp/SMS/email text correctly
  // softens "just checking in… (now overdue)" rather than the neutral
  // "just checking in…" used by the recent-view 60-min cohort.
  let followUpIntents = null;
  const surface = invoice.public_token ? buildShareSurfaceForInvoice(invoice) : null;
  if (surface && surface.followUpIntents && surface.url) {
    followUpIntents = Object.assign({}, surface.followUpIntents, { url: surface.url });
  }
  // Only surface clientEmail when it's a non-blank string — the view gates
  // the server-sent reminder button on its presence (no email = no button,
  // matching the POST route's no_client_email 400).
  const clientEmail = typeof invoice.client_email === 'string' && invoice.client_email.trim()
    ? invoice.client_email.trim() : '';
  return {
    id: invoice.id,
    invoiceNumber: invoice.invoice_number || '',
    clientName: invoice.client_name || '',
    clientEmail,
    total: Number(invoice.total) - amountPaid(invoice) || 0,
    daysPastDue,
    status: invoice.status || 'sent',
    followUpIntents
  };
}

async function loadRecentClients(userId) {
  try {
    const rows = await db.getRecentClientsForUser(userId, 10);
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    console.error('Recent clients lookup failed:', err && err.message);
    return [];
  }
}

async function loadRecentItems(userId) {
  try {
    if (typeof db.getRecentItemsForUser !== 'function') return [];
    const rows = await db.getRecentItemsForUser(userId, 8);
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    console.error('Recent items lookup failed:', err && err.message);
    return [];
  }
}

async function loadRecentRevenueStats(userId, days = 30) {
  try {
    return await db.getRecentRevenueStats(userId, days);
  } catch (err) {
    console.error('Recent revenue stats lookup failed:', err && err.message);
    return null;
  }
}

/*
 * Builds the first-paid celebration banner payload (#49). Returns
 * { firstPaidAt, daysSince, referralUrl } when the user is inside the
 * 7-day window from their first paid invoice, null otherwise. Lazy-generates
 * the user's referral_code on first banner render so existing pre-#49 users
 * who just got their first paid invoice also get a code attached.
 */
const CELEBRATION_WINDOW_DAYS = 7;

async function loadCelebration(user) {
  if (!user || !user.first_paid_at) return null;
  const firstPaidMs = new Date(user.first_paid_at).getTime();
  if (!Number.isFinite(firstPaidMs)) return null;
  const ageMs = Date.now() - firstPaidMs;
  if (ageMs < 0) return null;
  const daysSince = Math.floor(ageMs / 86400000);
  if (daysSince >= CELEBRATION_WINDOW_DAYS) return null;
  let code = user.referral_code;
  if (!code && typeof db.getOrCreateReferralCode === 'function') {
    try {
      code = await db.getOrCreateReferralCode(user.id);
    } catch (err) {
      console.error('Referral code lazy-generate failed:', err && err.message);
    }
  }
  if (!code) return null;
  return {
    firstPaidAt: user.first_paid_at,
    daysSince,
    referralUrl: buildReferralUrl(code)
  };
}

/*
 * Decides whether to show the last-N-days "what you collected" card on the
 * dashboard (INTERNAL_TODO #107). Hidden for free users and for anyone who
 * has zero paid invoices in the window — the card is a positive-momentum
 * surface, not an empty-state nag. `stats` is whatever loadRecentRevenueStats
 * returned (object on success, null on DB failure or missing user).
 */
function buildRecentRevenueCard(user, stats) {
  if (!user) return null;
  if (user.plan === 'free') return null;
  if (!stats || typeof stats !== 'object') return null;
  const totalPaid = Number(stats.totalPaid) || 0;
  const invoiceCount = parseInt(stats.invoiceCount, 10) || 0;
  const clientCount = parseInt(stats.clientCount, 10) || 0;
  const unpaidCount = parseInt(stats.unpaidCount, 10) || 0;
  // Card stays gated on having at least one paid invoice in the window —
  // the 30d default determines whether the card appears at all on SSR.
  // unpaidCount is threaded through so toggle re-fetches can drive the
  // quiet-window recovery CTA (#127) when the user toggles to a window
  // with totalPaid===0 but has open unpaid invoices to follow up on.
  if (invoiceCount === 0) return null;
  return {
    days: parseInt(stats.days, 10) || 30,
    totalPaid,
    invoiceCount,
    clientCount,
    unpaidCount
  };
}

/*
 * JSON endpoint that powers the dashboard's recent-revenue window toggle
 * (INTERNAL_TODO #117). Reuses the same db.getRecentRevenueStats helper +
 * buildRecentRevenueCard render shape used by the SSR dashboard. Days arg
 * is whitelisted to [7, 30, 90] — any other value (including 0, negative,
 * or out-of-range) falls back to 30. Free-plan users get a 200 with
 * `card: null` so the client can hide the card without a 4xx error
 * branch; this matches the SSR behaviour (free → null card) exactly.
 *
 * Mounted before /:id so 'api' isn't matched as an invoice id.
 */
router.get('/api/recent-revenue', requireAuth, async (req, res) => {
  const requested = parseInt(req.query.days, 10);
  const days = RECENT_REVENUE_WINDOWS.includes(requested) ? requested : 30;
  try {
    const [user, stats] = await Promise.all([
      db.getUserById(req.session.user.id),
      loadRecentRevenueStats(req.session.user.id, days)
    ]);
    const card = buildRecentRevenueCard(user, stats);
    // Surface unpaidCount at the top level too, so the quiet-window
    // recovery CTA (#127) can fire even when card===null (i.e. when
    // invoiceCount===0 in this window — buildRecentRevenueCard returns
    // null in that case but the user may still have open unpaid invoices
    // worth following up on).
    const unpaidCount = stats && typeof stats === 'object'
      ? parseInt(stats.unpaidCount, 10) || 0
      : 0;
    // Thread the owner's currency symbol into the toggle response so the
    // Alpine factory's formatMoney() re-renders totalPaid in the right
    // symbol after a window switch (matches the SSR dashboard render).
    const ownerCurrency = (user && user.default_currency) ? user.default_currency : 'USD';
    const currencySymbol = getCurrencySymbol(ownerCurrency);
    res.set('Cache-Control', 'no-store');
    res.json({ days, card, unpaidCount, currencySymbol });
  } catch (err) {
    console.error('Recent revenue API error:', err && err.message);
    res.status(500).json({ days, card: null, error: 'lookup_failed' });
  }
});

/*
 * "Quick invoice" express form (Milestone 2). The full /invoices/new form is
 * the highest-friction surface in the activation funnel: client name + email
 * + address + line-items array + qty + unit price + tax rate + notes + dates
 * is a lot of typing to produce the very first invoice. The Duplicate button
 * helps repeat clients and seed-duplicators, but a brand-new user with no
 * past invoices still hits the blank-form wall.
 *
 * Quick takes three fields — client name, description, amount — and fills in
 * everything else with sensible defaults (today's date, 30-day terms, single
 * line item with qty=1, no tax, no notes, next auto-generated invoice
 * number). On submit the user lands on /invoices/:id where the share-intent
 * buttons are already prefetched and visible on first paint, so the path
 * from "I want to bill someone" to "I sent them an invoice" collapses to
 * a single form + a single share tap.
 *
 * Same FREE_LIMIT gate as POST /invoices/new (3-invoice cap on the free
 * tier). Validation mirrors the same express-validator pattern. The view
 * is plan-agnostic; free, Pro, and Agency owners all see the same form.
 */
router.get('/quick', requireAuth, async (req, res) => {
  const user = await db.getUserById(req.session.user.id);
  if (!user) return res.redirect('/auth/login');
  if (user.plan === 'free' && user.invoice_count >= FREE_LIMIT) {
    return res.redirect('/invoices?limit_hit=1');
  }
  const pending = readPendingQuickInvoice(user);
  // ?client_name=&client_email=&client_phone= URL prefill (dashboard's
  // recent-client quick-picker links here). Autosaved pending draft always
  // wins — the freelancer's saved in-progress work is never stomped by a
  // fresh dashboard-chip navigation. Prefill only appears when there is no
  // pending draft.
  const urlPrefill = pending ? null : readClientPrefillFromQuery(req.query);
  const initialSubmitted = pending || urlPrefill || null;
  // Recent-clients quick-pick: a returning user making their second / Nth
  // invoice against a client they've billed before should one-tap-fill the
  // name + email instead of retyping. The /invoices/new form has had this
  // dropdown for some time; the quick form (the post-signup activation
  // surface AND the natural fast-path for repeat invoicing) was missing it.
  // Soft-fails to [] on any DB hiccup so the form still renders.
  // Recent-clients + recent-items quick-pick dropdowns. Both run
  // concurrently — the recent-items extract from invoices.items JSONB
  // costs an extra round-trip; pulling alongside the clients query
  // keeps the GET latency flat. Each soft-fails to [] independently
  // so a single helper hiccup doesn't strand the other dropdown.
  const [recentClients, recentItems] = await Promise.all([
    loadRecentClients(req.session.user.id),
    loadRecentItems(req.session.user.id)
  ]);
  // ?welcome=1 fires right after POST /auth/register, where we now drop
  // new signups directly on /invoices/quick instead of /dashboard. The
  // template renders a one-time hero banner when this flag is true so
  // the new user sees a personal welcome above the form. Any other entry
  // path (nav, /invoices > "New", magic-login from welcome email) hits
  // this route without the query and skips the banner.
  const currency = resolveInvoiceCurrency(null, user);
  const currencySymbol = getCurrencySymbol(currency);
  res.render('invoice-quick', {
    title: 'Quick invoice',
    user,
    flash: null,
    submitted: initialSubmitted,
    pendingRestored: !!pending,
    recentClients,
    recentItems,
    servicePresets: SERVICE_PRESETS,
    currency,
    currencySymbol,
    welcome: req.query && req.query.welcome === '1',
    noindex: true
  });
});

/*
 * "Continue your draft invoice" autosave endpoint (Milestone 2). The
 * /invoices/quick form posts a JSON body here on every debounced input
 * change so a user who starts typing then bounces can pick up where they
 * left off — both via the form pre-fill on next GET /invoices/quick AND
 * via the dashboard "Continue your draft invoice" banner. Auth-required;
 * the in-progress draft is per-user. CSRF protected via the same
 * middleware as every other authed POST.
 *
 * The endpoint is forgiving by design: unknown fields are ignored, missing
 * fields are treated as empty strings, oversize fields are clamped at 500
 * chars (32 for amount). An all-empty payload clears the pending row
 * rather than storing { '', '', '', '' } — keeps the dashboard banner
 * from firing on a phantom draft after the user backspaces every field.
 */
router.post('/quick/autosave', requireAuth, async (req, res) => {
  try {
    const normalized = normalizePendingQuickInvoiceInput(req.body);
    if (!normalized) {
      return res.json({ ok: true, stored: false });
    }
    if (normalized.allEmpty) {
      await db.clearPendingQuickInvoice(req.session.user.id);
      return res.json({ ok: true, stored: false });
    }
    await db.setPendingQuickInvoice(req.session.user.id, normalized.payload);
    res.json({ ok: true, stored: true });
  } catch (err) {
    console.error('Quick invoice autosave error:', err && err.message);
    res.status(500).json({ ok: false, error: 'server_error' });
  }
});

router.post('/quick', requireAuth, [
  body('client_name').trim().notEmpty().withMessage('Client name is required'),
  body('description').trim().notEmpty().withMessage('Describe what you did so the client recognises the bill'),
  body('amount').isFloat({ gt: 0 }).withMessage('Amount must be greater than $0')
], async (req, res) => {
  const user = await db.getUserById(req.session.user.id);
  if (!user) return res.redirect('/auth/login');
  if (user.plan === 'free' && user.invoice_count >= FREE_LIMIT) {
    return res.redirect('/invoices?limit_hit=1');
  }

  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    const currency = resolveInvoiceCurrency(null, user);
    const currencySymbol = getCurrencySymbol(currency);
    return res.render('invoice-quick', {
      title: 'Quick invoice',
      user,
      flash: { type: 'error', message: errors.array()[0].msg },
      submitted: {
        client_name: req.body.client_name || '',
        client_email: req.body.client_email || '',
        client_phone: req.body.client_phone || '',
        description: req.body.description || '',
        amount: req.body.amount || '',
        payment_instructions: req.body.payment_instructions || '',
        business_name: req.body.business_name || ''
      },
      servicePresets: SERVICE_PRESETS,
      currency,
      currencySymbol,
      noindex: true
    });
  }

  try {
    const amount = parseFloat(req.body.amount);
    const description = String(req.body.description).trim();
    const today = new Date();
    const issued_date = today.toISOString().split('T')[0];
    const paymentTermsDays = resolvePaymentTermsDays(user);
    const due_date = new Date(today.getTime() + paymentTermsDays * 86400000).toISOString().split('T')[0];
    const invoice_number = await db.getNextInvoiceNumber(req.session.user.id);

    const client_email = req.body.client_email ? String(req.body.client_email).trim() : null;
    // Normalise the client phone through the same digits+optional-leading-"+"
    // whitelist used by the share-link helpers. A malformed phone (mistyped,
    // letters, too short / too long) silently drops to null so the form
    // submission is never rejected on a soft optional field — the share
    // intents simply fall back to the no-recipient default.
    const client_phone = normalizeClientPhone(req.body.client_phone);
    const defaultNotes = (user && typeof user.default_invoice_notes === 'string')
      ? user.default_invoice_notes.trim() : '';
    const invoice = await db.createInvoice({
      user_id: req.session.user.id,
      invoice_number,
      client_name: String(req.body.client_name).trim(),
      client_email,
      client_address: null,
      client_phone,
      items: [{ description, quantity: 1, unit_price: amount }],
      subtotal: amount,
      tax_rate: 0,
      tax_amount: 0,
      total: amount,
      notes: defaultNotes.length > 0 ? defaultNotes : null,
      issued_date,
      due_date
    });

    req.session.user.invoice_count = (req.session.user.invoice_count || 0) + 1;

    // Eagerly mint the public share token so downstream activation surfaces
    // (dashboard fresh-draft prompt's one-tap WhatsApp/SMS/Copy buttons, the
    // /invoices/:id share-link prefetch) have the token available from the
    // moment of creation rather than the next page render. Cuts the
    // signup → first-sent path by one round-trip on mobile, where the
    // freelancer often returns to the dashboard between create and send.
    // Best-effort — a mint failure logs and continues; the legacy lazy-mint
    // on GET /invoices/:id will catch it on the next page load.
    try {
      const token = await db.getOrCreatePublicToken(invoice.id, req.session.user.id);
      if (token) invoice.public_token = token;
    } catch (e) {
      console.error('Quick invoice public-token mint failed:', e && e.message);
    }

    // Clear the autosaved "Continue your draft invoice" payload — the
    // freelancer has now created the real invoice, so the dashboard banner
    // + the GET /invoices/quick pre-fill must stop firing. Best-effort:
    // never blocks the redirect (a stuck banner is recoverable; a 500 on
    // create is not).
    try {
      await db.clearPendingQuickInvoice(req.session.user.id);
    } catch (e) {
      console.error('Quick invoice clear pending failed:', e && e.message);
    }

    // Inline "How will your client pay you?" capture (Milestone 4 — first
    // invoice sent → first payment received). Free-tier owners with no
    // Stripe Pay button get the optional textarea on /invoices/quick; if
    // they filled it in we persist to users.payment_instructions BEFORE
    // the user reaches /invoices/:id, so the very first share link they
    // tap (the draft-send banner is one click away) already carries the
    // payment instructions on the public /i/<token> page. Gated server-
    // side on plan=free AND no existing instructions so a Pro user (who
    // has a Pay Link) or a free user who already saved instructions can't
    // accidentally overwrite via a forged payload. Best-effort: never
    // blocks the redirect.
    if (typeof req.body.payment_instructions === 'string'
        && user.plan === 'free'
        && (!user.payment_instructions || !String(user.payment_instructions).trim())) {
      const payInstr = req.body.payment_instructions.trim();
      if (payInstr.length > 0 && payInstr.length <= 2000) {
        try {
          await db.updateUser(req.session.user.id, { payment_instructions: payInstr });
        } catch (e) {
          console.error('Quick invoice payment-instructions save failed:', e && e.message);
        }
      }
    }

    // Inline business-name capture (Milestone 3 — first invoice created →
    // first invoice sent). Signup form only collects name/email/password,
    // so a brand-new user reaches /invoices/quick with users.business_name
    // = NULL. Without this capture, the rendered /invoices/:id header
    // shows "Your Business" and the public /i/<token> page introduces the
    // sender to the client as "A DecentInvoice user" — both deterrents to
    // hitting Send on the first invoice they create. Gated server-side
    // on the user's current value being empty so a forged payload can't
    // overwrite an already-set business name. Plan-agnostic — Pro/Agency
    // users who upgraded before filling in settings hit the same gap.
    // Best-effort: never blocks the invoice redirect.
    if (typeof req.body.business_name === 'string'
        && (!user.business_name || !String(user.business_name).trim())) {
      const bizName = req.body.business_name.trim();
      if (bizName.length > 0 && bizName.length <= 255) {
        try {
          await db.updateUser(req.session.user.id, { business_name: bizName });
        } catch (e) {
          console.error('Quick invoice business-name save failed:', e && e.message);
        }
      }
    }

    // Combined create+open-WhatsApp path: the freelancer ticked "Create &
    // open WhatsApp" on the form (the free-tier analog of the Pro/Agency
    // create_and_email shortcut). Collapses create → land on /:id → tap
    // WhatsApp into a single action. Plan-agnostic — no plan gate is
    // needed because the action only flips status + redirects to a wa.me/
    // deep link, both of which the existing /share-intent endpoint already
    // exposes to every plan. Skipped silently if the eagerly-minted public
    // token didn't land (rare DB hiccup above) so the user falls through to
    // the normal /:id redirect where the draft-send-banner has the same
    // WhatsApp button.
    if (req.body.action === 'create_and_whatsapp') {
      const waSurface = invoice.public_token
        ? buildShareSurfaceForInvoice(invoice)
        : null;
      const waUrl = waSurface && waSurface.shareIntents && waSurface.shareIntents.whatsapp;
      if (waUrl) {
        try {
          await db.markInvoiceSentFromShareIntent(invoice.id, req.session.user.id);
        } catch (e) {
          console.error('Quick invoice WhatsApp share-flip failed:', e && e.message);
        }
        triggerFirstSentCelebration(db, req.session.user.id, invoice)
          .catch(e => console.error('First-sent celebration error:', e && e.message));
        req.session.flash = {
          type: 'success',
          message: `Invoice ${invoice.invoice_number} marked as sent — pick a WhatsApp contact to deliver the link.`
        };
        return res.redirect(waUrl);
      }
      // Token mint failed earlier — land the user on /:id so they can tap
      // WhatsApp manually from the draft-send-banner instead of bouncing.
      req.session.flash = {
        type: 'error',
        message: 'Invoice created — tap WhatsApp below to share the link.'
      };
      return res.redirect(`/invoices/${invoice.id}`);
    }

    // Combined create+open-SMS path: the US/Canada/UK freelancer cohort runs
    // most client comms over SMS, not WhatsApp; the WhatsApp shortcut alone
    // leaves them with no one-tap send shortcut at all on /quick. Mirrors
    // create_and_whatsapp exactly except the redirect target is the sms:
    // deep link from the same share-link surface, so the share-flip semantics
    // (atomic draft→sent, first-sent celebration, idempotent at SQL layer)
    // match. Plan-agnostic for the same reason as create_and_whatsapp: a
    // forged action from a Pro user is a benign no-op equivalent to tapping
    // SMS on /share-intent.
    if (req.body.action === 'create_and_sms') {
      const smsSurface = invoice.public_token
        ? buildShareSurfaceForInvoice(invoice)
        : null;
      const smsUrl = smsSurface && smsSurface.shareIntents && smsSurface.shareIntents.sms;
      if (smsUrl) {
        try {
          await db.markInvoiceSentFromShareIntent(invoice.id, req.session.user.id);
        } catch (e) {
          console.error('Quick invoice SMS share-flip failed:', e && e.message);
        }
        triggerFirstSentCelebration(db, req.session.user.id, invoice)
          .catch(e => console.error('First-sent celebration error:', e && e.message));
        req.session.flash = {
          type: 'success',
          message: `Invoice ${invoice.invoice_number} marked as sent — pick a contact in Messages to deliver the link.`
        };
        return res.redirect(smsUrl);
      }
      req.session.flash = {
        type: 'error',
        message: 'Invoice created — tap SMS below to share the link.'
      };
      return res.redirect(`/invoices/${invoice.id}`);
    }

    // Combined create+open-Email path (free/business tier): mirrors
    // create_and_sms + create_and_whatsapp exactly except the redirect
    // target is the mailto: deep link. The email-first freelancer cohort
    // (accountants, lawyers, consultants, US remote services) bills over
    // email; the SMS + WhatsApp shortcuts leave them with no one-tap send
    // path so they save-as-draft, bounce to /:id, and click mailto from
    // the draft-send-banner. Server-side gate: client_email must be
    // present so the mailto: recipient slot is actually populated — an
    // empty mailto: with no recipient defeats the purpose. Plan-agnostic
    // (Pro users keep their server-side create_and_email; a forged Pro
    // payload here just falls back to the SMS-shape mailto behaviour,
    // which is a benign no-op).
    if (req.body.action === 'create_and_mailto') {
      const mailtoSurface = invoice.public_token && client_email
        ? buildShareSurfaceForInvoice(invoice)
        : null;
      const mailtoUrl = mailtoSurface && mailtoSurface.shareIntents && mailtoSurface.shareIntents.mailto;
      if (mailtoUrl) {
        try {
          await db.markInvoiceSentFromShareIntent(invoice.id, req.session.user.id);
        } catch (e) {
          console.error('Quick invoice mailto share-flip failed:', e && e.message);
        }
        triggerFirstSentCelebration(db, req.session.user.id, invoice)
          .catch(e => console.error('First-sent celebration error:', e && e.message));
        req.session.flash = {
          type: 'success',
          message: `Invoice ${invoice.invoice_number} marked as sent — your email app has the message ready to send to ${client_email}.`
        };
        return res.redirect(mailtoUrl);
      }
      req.session.flash = {
        type: 'error',
        message: 'Invoice created — tap Email below to share the link.'
      };
      return res.redirect(`/invoices/${invoice.id}`);
    }

    // Combined create+send path: the freelancer ticked "Create & email to
    // client" on the form, which collapses the create → land on /:id →
    // click "Send by email" two-step into a single action. Gated on
    // Pro/Agency plan + a populated client_email — the view hides the
    // button otherwise; the server hard-gates here as defence-in-depth so
    // a free-tier client tampering with the form payload cannot bypass the
    // pro-lock email surface.
    const sendEmail = req.body.action === 'create_and_email'
      && ['pro', 'business', 'agency'].includes(user.plan)
      && !!client_email;

    if (sendEmail) {
      let sendResult = null;
      try {
        sendResult = await emailInvoice(invoice, user);
      } catch (e) {
        console.error('Quick invoice email send threw:', e && e.message);
      }
      if (sendResult && sendResult.ok === true) {
        // Atomic draft → sent flip, matching the share-intent + /:id/email-client surfaces.
        try {
          await db.markInvoiceSentFromShareIntent(invoice.id, req.session.user.id);
        } catch (e) {
          console.error('Quick invoice status flip failed:', e && e.message);
        }
        // First-sent celebration — the create+email shortcut is the lowest-
        // friction path from signup to a real sent invoice; this is exactly
        // the cohort that benefits most from the celebration reinforcement.
        triggerFirstSentCelebration(db, req.session.user.id, invoice)
          .catch(e => console.error('First-sent celebration error:', e && e.message));
        req.session.flash = {
          type: 'success',
          message: `Invoice created and emailed to ${client_email}.`
        };
      } else {
        const reason = (sendResult && sendResult.reason) || 'send_failed';
        const copy = reason === 'not_configured'
          ? 'Invoice created, but email delivery is not configured yet. Use the share buttons below to send it.'
          : 'Invoice created, but the email could not be sent. Use the share buttons below to send it.';
        req.session.flash = { type: 'error', message: copy };
      }
      return res.redirect(`/invoices/${invoice.id}`);
    }

    req.session.flash = {
      type: 'success',
      message: 'Invoice created — share it with your client below to mark it as sent.'
    };
    return res.redirect(`/invoices/${invoice.id}`);
  } catch (err) {
    console.error('Quick invoice create error:', err && err.message);
    const currency = resolveInvoiceCurrency(null, user);
    const currencySymbol = getCurrencySymbol(currency);
    return res.render('invoice-quick', {
      title: 'Quick invoice',
      user,
      flash: { type: 'error', message: 'Failed to save invoice. Please try again.' },
      submitted: {
        client_name: req.body.client_name || '',
        client_email: req.body.client_email || '',
        description: req.body.description || '',
        amount: req.body.amount || '',
        payment_instructions: req.body.payment_instructions || '',
        business_name: req.body.business_name || ''
      },
      servicePresets: SERVICE_PRESETS,
      currency,
      currencySymbol,
      noindex: true
    });
  }
});

router.get('/new', requireAuth, async (req, res) => {
  const user = await db.getUserById(req.session.user.id);
  if (!user) return res.redirect('/auth/login');
  if (user.plan === 'free' && user.invoice_count >= FREE_LIMIT) {
    return res.redirect('/invoices?limit_hit=1');
  }
  const [invoiceNumber, recentClients, recentItems] = await Promise.all([
    db.getNextInvoiceNumber(req.session.user.id),
    loadRecentClients(req.session.user.id),
    loadRecentItems(req.session.user.id)
  ]);
  const clientId = /^[1-9]\d{0,8}$/.test(req.query.client_id || '') ? Number(req.query.client_id) : null;
  const client = clientId
    ? await loadOptional('Client', () => db.getClientById(clientId, req.session.user.id), null) : null;
  const currency = resolveInvoiceCurrency(null, user);
  const currencySymbol = getCurrencySymbol(currency);
  res.render('invoice-form', {
    title: 'New Invoice',
    invoice: null,
    prefillClient: client,
    supportedCurrencies: SUPPORTED_CURRENCIES,
    invoiceNumber,
    recentClients,
    recentItems,
    servicePresets: SERVICE_PRESETS,
    user,
    flash: null,
    currency,
    currencySymbol,
    noindex: true
  });
});

router.post('/new', requireAuth, [
  body('client_name').trim().notEmpty().withMessage('Client name is required'),
  body('items').notEmpty().withMessage('At least one line item is required')
], async (req, res) => {
  const user = await db.getUserById(req.session.user.id);
  if (!user) return res.redirect('/auth/login');
  if (user.plan === 'free' && user.invoice_count >= FREE_LIMIT) {
    return res.redirect('/invoices?limit_hit=1');
  }

  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    const [invoiceNumber, recentClients, recentItems] = await Promise.all([
      db.getNextInvoiceNumber(req.session.user.id),
      loadRecentClients(req.session.user.id),
      loadRecentItems(req.session.user.id)
    ]);
    const currency = resolveInvoiceCurrency({ currency: req.body.currency }, user);
    const currencySymbol = getCurrencySymbol(currency);
    return res.render('invoice-form', {
      title: 'New Invoice',
      invoice: null, supportedCurrencies: SUPPORTED_CURRENCIES, invoiceNumber, recentClients, recentItems,
      servicePresets: SERVICE_PRESETS,
      user,
      flash: { type: 'error', message: errors.array()[0].msg },
      submitted: formDraft(req.body),
      currency,
      currencySymbol,
      noindex: true
    });
  }

  try {
    let items = [];
    try { items = JSON.parse(req.body.items); } catch (_) {}

    const subtotal = parseFloat(req.body.subtotal) || 0;
    const tax_rate = parseFloat(req.body.tax_rate) || 0;
    const tax_amount = parseFloat(req.body.tax_amount) || 0;
    const total = parseFloat(req.body.total) || 0;

    const invoice = await db.createInvoice({
      user_id: req.session.user.id,
      invoice_number: req.body.invoice_number,
      client_name: req.body.client_name,
      client_email: req.body.client_email || null,
      client_address: req.body.client_address || null,
      client_phone: normalizeClientPhone(req.body.client_phone),
      currency: normalizeCurrencyCode(req.body.currency),
      items, subtotal, tax_rate, tax_amount, total,
      notes: req.body.notes || null,
      issued_date: req.body.issued_date || new Date().toISOString().split('T')[0],
      due_date: req.body.due_date || null
    });

    req.session.user.invoice_count = (req.session.user.invoice_count || 0) + 1;
    // Eager public-token mint (mirrors the /quick path): downstream surfaces
    // get share intents on the next dashboard render without a lazy round-trip.
    // The token is attached to the just-created invoice object so the
    // create_and_{whatsapp,sms,mailto} branches below can build a share
    // surface without a second DB round-trip.
    try {
      const _newToken = await db.getOrCreatePublicToken(invoice.id, req.session.user.id);
      if (_newToken) invoice.public_token = _newToken;
    } catch (e) {
      console.error('New invoice public-token mint failed:', e && e.message);
    }

    // Inline business_name capture, mirroring POST /quick. The /new advanced
    // form is the activation path for users with multi-line work; without
    // this, their first share lands with a "Your Business" header. Gated
    // server-side on the user's current value being empty so a forged
    // payload can't stomp an existing brand. Plan-agnostic.
    if (typeof req.body.business_name === 'string'
        && (!user.business_name || !String(user.business_name).trim())) {
      const bizName = req.body.business_name.trim();
      if (bizName.length > 0 && bizName.length <= 255) {
        try {
          await db.updateUser(req.session.user.id, { business_name: bizName });
        } catch (e) {
          console.error('New invoice business-name save failed:', e && e.message);
        }
      }
    }

    // Inline payment_instructions capture, mirroring POST /quick. Free-tier
    // owners have no Stripe Pay button; the public /i/<token> share page
    // otherwise has no payment path for the client. Server hard-gates on
    // plan=free AND no existing instructions so a Pro user (who has a Pay
    // Link) or a free user who already saved instructions can't overwrite
    // via a forged payload.
    if (typeof req.body.payment_instructions === 'string'
        && user.plan === 'free'
        && (!user.payment_instructions || !String(user.payment_instructions).trim())) {
      const payInstr = req.body.payment_instructions.trim();
      if (payInstr.length > 0 && payInstr.length <= 2000) {
        try {
          await db.updateUser(req.session.user.id, { payment_instructions: payInstr });
        } catch (e) {
          console.error('New invoice payment-instructions save failed:', e && e.message);
        }
      }
    }

    // One-tap share shortcuts (Milestone 3 — first invoice created → first
    // invoice sent). Mirror the /invoices/quick create_and_{whatsapp,sms,
    // mailto} branches to close the free-tier gap where the advanced form
    // had no send lane at all: on POST /new a free user could only Save-as-
    // draft, then bounce to /invoices/:id and click the share buttons from
    // there. That extra round-trip is exactly the "biggest single drop-off"
    // PLAN.md names on this milestone. Each branch: mint-guarded share URL
    // → atomic draft→sent flip → first-sent celebration → 302 to the deep
    // link so the freelancer lands in WhatsApp / Messages / Mail with the
    // pre-filled body ready to send. Plan-agnostic (Pro/Agency keep their
    // primary create_and_email lane; a forged Pro payload here just falls
    // through to the SMS-shape share-flip, a benign no-op equivalent to
    // tapping the same button on /share-intent).
    if (req.body.action === 'create_and_whatsapp') {
      const waSurface = invoice.public_token
        ? buildShareSurfaceForInvoice(invoice)
        : null;
      const waUrl = waSurface && waSurface.shareIntents && waSurface.shareIntents.whatsapp;
      if (waUrl) {
        try {
          await db.markInvoiceSentFromShareIntent(invoice.id, req.session.user.id);
        } catch (e) {
          console.error('New invoice WhatsApp share-flip failed:', e && e.message);
        }
        triggerFirstSentCelebration(db, req.session.user.id, invoice)
          .catch(e => console.error('First-sent celebration error:', e && e.message));
        req.session.flash = {
          type: 'success',
          message: `Invoice ${invoice.invoice_number} marked as sent — pick a WhatsApp contact to deliver the link.`
        };
        return res.redirect(waUrl);
      }
      req.session.flash = {
        type: 'error',
        message: 'Invoice created — tap WhatsApp below to share the link.'
      };
      return res.redirect(`/invoices/${invoice.id}`);
    }

    if (req.body.action === 'create_and_sms') {
      const smsSurface = invoice.public_token
        ? buildShareSurfaceForInvoice(invoice)
        : null;
      const smsUrl = smsSurface && smsSurface.shareIntents && smsSurface.shareIntents.sms;
      if (smsUrl) {
        try {
          await db.markInvoiceSentFromShareIntent(invoice.id, req.session.user.id);
        } catch (e) {
          console.error('New invoice SMS share-flip failed:', e && e.message);
        }
        triggerFirstSentCelebration(db, req.session.user.id, invoice)
          .catch(e => console.error('First-sent celebration error:', e && e.message));
        req.session.flash = {
          type: 'success',
          message: `Invoice ${invoice.invoice_number} marked as sent — pick a contact in Messages to deliver the link.`
        };
        return res.redirect(smsUrl);
      }
      req.session.flash = {
        type: 'error',
        message: 'Invoice created — tap SMS below to share the link.'
      };
      return res.redirect(`/invoices/${invoice.id}`);
    }

    if (req.body.action === 'create_and_mailto') {
      // Gate on client_email so the resulting mailto: has a recipient. An
      // empty recipient defeats the shortcut and hides the atomic flip's
      // intent (draft→sent with no actual delivery path). Missing email
      // falls back to /:id with an error flash so the user can add one and
      // retry — same shape as the /quick create_and_mailto branch.
      const mailtoSurface = invoice.public_token && invoice.client_email
        ? buildShareSurfaceForInvoice(invoice)
        : null;
      const mailtoUrl = mailtoSurface && mailtoSurface.shareIntents && mailtoSurface.shareIntents.mailto;
      if (mailtoUrl) {
        try {
          await db.markInvoiceSentFromShareIntent(invoice.id, req.session.user.id);
        } catch (e) {
          console.error('New invoice mailto share-flip failed:', e && e.message);
        }
        triggerFirstSentCelebration(db, req.session.user.id, invoice)
          .catch(e => console.error('First-sent celebration error:', e && e.message));
        req.session.flash = {
          type: 'success',
          message: `Invoice ${invoice.invoice_number} marked as sent — your email app has the message ready to send to ${invoice.client_email}.`
        };
        return res.redirect(mailtoUrl);
      }
      req.session.flash = {
        type: 'error',
        message: 'Invoice created — tap Email below to share the link.'
      };
      return res.redirect(`/invoices/${invoice.id}`);
    }

    // Combined create+email path (Milestone 3 — first invoice created →
    // first invoice sent). Mirrors the proven /invoices/quick create+email
    // branch: collapse create → land on /:id → tap Send into one submit
    // for advanced-form Pro/Agency users (the line-items / tax / custom-
    // dates cohort, which is exactly the high-LTV billing pattern). Hard-
    // gated on plan + client_email being present — defence-in-depth
    // against a free-tier client forging the action payload past the
    // view-side button hide.
    const sendEmail = req.body.action === 'create_and_email'
      && ['pro', 'business', 'agency'].includes(user.plan)
      && !!invoice.client_email;

    if (sendEmail) {
      let sendResult = null;
      try {
        sendResult = await emailInvoice(invoice, user);
      } catch (e) {
        console.error('New invoice email send threw:', e && e.message);
      }
      if (sendResult && sendResult.ok === true) {
        try {
          await db.markInvoiceSentFromShareIntent(invoice.id, req.session.user.id);
        } catch (e) {
          console.error('New invoice status flip failed:', e && e.message);
        }
        triggerFirstSentCelebration(db, req.session.user.id, invoice)
          .catch(e => console.error('First-sent celebration error:', e && e.message));
        req.session.flash = {
          type: 'success',
          message: `Invoice created and emailed to ${invoice.client_email}.`
        };
      } else {
        const reason = (sendResult && sendResult.reason) || 'send_failed';
        const copy = reason === 'not_configured'
          ? 'Invoice created, but email delivery is not configured yet. Use the share buttons below to send it.'
          : 'Invoice created, but the email could not be sent. Use the share buttons below to send it.';
        req.session.flash = { type: 'error', message: copy };
      }
    }

    res.redirect(`/invoices/${invoice.id}`);
  } catch (err) {
    console.error('Create invoice error:', err);
    const [invoiceNumber, recentClients, recentItems] = await Promise.all([
      db.getNextInvoiceNumber(req.session.user.id),
      loadRecentClients(req.session.user.id),
      loadRecentItems(req.session.user.id)
    ]);
    const currency = resolveInvoiceCurrency({ currency: req.body.currency }, user);
    const currencySymbol = getCurrencySymbol(currency);
    res.render('invoice-form', {
      title: 'New Invoice', invoice: null, supportedCurrencies: SUPPORTED_CURRENCIES, invoiceNumber, recentClients, recentItems,
      servicePresets: SERVICE_PRESETS,
      user,
      flash: { type: 'error', message: 'Failed to save invoice. Please try again.' },
      submitted: formDraft(req.body),
      currency,
      currencySymbol,
      noindex: true
    });
  }
});

router.get('/:id', requireAuth, async (req, res) => {
  try {
    const invoice = await db.getInvoiceById(req.params.id, req.session.user.id);
    if (!invoice) return res.redirect('/dashboard');
    const user = await db.getUserById(req.session.user.id);
    const flash = req.session.flash;
    delete req.session.flash;
    const paymentMethods = parsePaymentMethods(process.env.STRIPE_PAYMENT_METHODS);

    // Eagerly mint the public share token + build the share-intent surface so
    // the public-share-section on the rendered page shows the WhatsApp / SMS /
    // Email buttons immediately — no "Generate share link" click required.
    // Cuts the most common freelancer-side path through Milestones 3-4 from
    // 2 clicks to 1. Wrapped in try/catch so a transient mint failure does NOT
    // break the page render — the Generate button is still in the DOM as a
    // fallback (gated on x-show="!url") and will run the legacy lazy-mint.
    let prefetchedShare = null;
    try {
      const token = await db.getOrCreatePublicToken(invoice.id, req.session.user.id);
      if (token) {
        prefetchedShare = buildShareSurfaceForInvoice(
          Object.assign({}, invoice, { public_token: token })
        );
      }
    } catch (err) {
      console.error('Share-link prefetch failed:', err && err.message);
    }

    const currency = resolveInvoiceCurrency(invoice, user);
    const currencySymbol = getCurrencySymbol(currency);
    const clientViewStatus = buildClientViewStatusCard(invoice, {
      followUpIntents: prefetchedShare && prefetchedShare.followUpIntents
        ? prefetchedShare.followUpIntents
        : null
    });
    const overdueInvoiceCard = buildOverdueInvoiceCard(invoice, {
      followUpIntents: prefetchedShare && prefetchedShare.followUpIntents
        ? prefetchedShare.followUpIntents
        : null
    });
    const paidNextInvoiceCard = buildPaidNextInvoiceCard(invoice, user);
    const [payments, recurring] = await Promise.all([
      loadOptional('Payments', () => db.getPaymentsForInvoice(invoice.id), []),
      loadOptional('Schedule', () => db.getRecurringForInvoice(invoice.id, req.session.user.id), null)
    ]);
    const todayIso = localIso(new Date());
    const issuedIso = invoice.issued_date ? localIso(new Date(invoice.issued_date)) : todayIso;
    res.render('invoice-view', {
      payments,
      recurring,
      activity: invoiceActivity(invoice, payments, currency),
      paymentLabels: PAYMENT_LABELS,
      paymentMethodOptions: PAYMENT_METHODS,
      frequencies: FREQUENCIES,
      canRepeat: !!user && PAID_PLANS.has(user.plan),
      suggestedRun: nextOccurrence(issuedIso, 'monthly', todayIso),
      todayIso,
      displayStatus: displayStatus(invoice),
      title: `Invoice ${invoice.invoice_number}`,
      invoice,
      user,
      flash,
      paymentMethods,
      prefetchedShare,
      clientViewStatus,
      overdueInvoiceCard,
      paidNextInvoiceCard,
      currency,
      currencySymbol,
      formatMoney,
      noindex: true
    });
  } catch (err) {
    console.error(err);
    res.redirect('/dashboard');
  }
});

router.get('/:id/print', requireAuth, async (req, res) => {
  try {
    const invoice = await db.getInvoiceById(req.params.id, req.session.user.id);
    if (!invoice) return res.redirect('/dashboard');
    const user = await db.getUserById(req.session.user.id);
    await ensurePayLink(db, invoice, user);
    const currency = resolveInvoiceCurrency(invoice, user);
    const currencySymbol = getCurrencySymbol(currency);
    res.render('invoice-print', {
      title: `Invoice ${invoice.invoice_number}`,
      invoice, user,
      currency, currencySymbol, formatMoney,
      noindex: true
    });
  } catch (err) {
    console.error(err);
    res.redirect('/dashboard');
  }
});

/*
 * Preview client email (Milestone 3 — first invoice created → first invoice
 * sent). Renders the exact subject + HTML body that lib/email.sendInvoiceEmail
 * would deliver to the invoice's client_email, sandboxed in an iframe so a
 * freelancer can verify "what my client will see" before tapping a share
 * button. Removes the dominant pre-send anxiety beat ("I don't know what
 * this looks like to them") that keeps users stuck in draft.
 *
 * Owner-only — db.getInvoiceById's user_id gate keeps a cross-tenant request
 * from rendering someone else's invoice. Cache-Control: no-store so the
 * preview never lands in an intermediate proxy. The iframe carries a strict
 * sandbox attribute so any owner-supplied content in the rendered email
 * (line-item descriptions, notes) cannot escape into the parent page even
 * if a future email-template change accidentally drops the existing
 * escapeHtml() guard.
 */
router.get('/:id/preview-email', requireAuth, async (req, res) => {
  try {
    const invoice = await db.getInvoiceById(req.params.id, req.session.user.id);
    if (!invoice) return res.redirect('/dashboard');
    const user = await db.getUserById(req.session.user.id);
    const owner = user || req.session.user || {};
    const emailSubject = buildInvoiceSubject(invoice, owner);
    const emailHtml = buildInvoiceHtml(invoice, owner);
    const emailText = buildInvoiceText(invoice, owner);
    const replyTo = resolveEmailReplyTo(owner);
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.render('invoice-preview-email', {
      title: `Preview email — ${invoice.invoice_number}`,
      invoice, user: owner, emailSubject, emailHtml, emailText, replyTo,
      noindex: true
    });
  } catch (err) {
    console.error('Email preview render failed:', err && err.message);
    res.redirect(`/invoices/${req.params.id}`);
  }
});

/*
 * Preview the public share page (Milestone 3 — first invoice created → first
 * invoice sent). Renders the same invoice-public view a client would see at
 * /i/<token>, but authenticated as the owner and with two consequential side
 * effects deliberately suppressed:
 *
 *   1. NO recordPublicInvoiceView. On a draft that helper atomically flips
 *      status draft → sent, stamps sent_via_share_view_at, and (through the
 *      dashboard flow) triggers the first-sent celebration + client-viewed
 *      email — the /i/<token> owner-preview note calls this "acceptable" but
 *      for an owner-initiated preview it is not: hitting Preview must not
 *      irreversibly send the invoice. Skipping the stamp keeps the counters
 *      honest.
 *   2. NO first_viewed_at / view_count bump. The dashboard "👀 Viewed" badge
 *      keys off view_count, so previewing an already-sent invoice must not
 *      lie ("Your client opened this — they didn't, you did").
 *
 * The rendered payment-claim form is hard-disabled in the template when
 * `preview` is truthy so the owner cannot accidentally POST a self-claim
 * to their own invoice.
 *
 * Cross-tenant + unknown-id both fall through the getInvoiceById user-id
 * gate to a 302 → /dashboard, matching the sibling /preview-email pattern.
 */
router.get('/:id/preview-public', requireAuth, async (req, res) => {
  try {
    const invoice = await db.getInvoiceById(req.params.id, req.session.user.id);
    if (!invoice) return res.redirect('/dashboard');
    const owner = await db.getUserById(req.session.user.id);
    if (!owner) return res.redirect('/dashboard');
    // The invoice-public view expects the joined owner_* fields the public
    // /i/<token> loader (getInvoiceByPublicToken) projects. Hydrate them
    // from the freshly-loaded owner row so ownership-scoped edits since
    // last session (business_name, payment_instructions, tap-to-pay
    // handles, default_currency, plan) reflect immediately in the preview.
    invoice.owner_id = owner.id;
    invoice.owner_name = owner.name;
    invoice.owner_email = owner.email;
    invoice.owner_reply_to_email = owner.reply_to_email;
    invoice.owner_business_name = owner.business_name;
    invoice.owner_business_address = owner.business_address;
    invoice.owner_business_email = owner.business_email;
    invoice.owner_business_phone = owner.business_phone;
    invoice.owner_payment_instructions = owner.payment_instructions;
    invoice.owner_venmo_handle = owner.venmo_handle;
    invoice.owner_cashapp_handle = owner.cashapp_handle;
    invoice.owner_paypal_me_handle = owner.paypal_me_handle;
    invoice.owner_zelle_handle = owner.zelle_handle;
    invoice.owner_default_currency = owner.default_currency;
    invoice.owner_plan = owner.plan;
    // The client's first visit would create the Pay button; show it here too.
    await ensurePayLink(db, invoice, owner);

    const invoiceCurrency = resolveInvoiceCurrency(invoice);
    const tapToPayLinks = buildPayLinks({
      venmo: invoice.owner_venmo_handle,
      cashapp: invoice.owner_cashapp_handle,
      paypal: invoice.owner_paypal_me_handle,
      zelle: invoice.owner_zelle_handle,
      amount: balanceDue(invoice) || invoice.total,
      invoiceNumber: invoice.invoice_number,
      currency: invoiceCurrency
    });
    const ogFields = buildPublicInvoiceOg(invoice) || {};

    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.render('invoice-public', {
      title: `Preview — ${invoice.invoice_number}`,
      invoice,
      displayStatus: displayStatus(invoice),
      preview: true,
      publicPage: true,
      paymentClaimMethods: ['cash', 'check', 'venmo', 'zelle', 'bank_transfer', 'paypal', 'other'],
      paymentClaimReferenceMax: 200,
      paymentClaimNoteMax: 1000,
      justClaimed: false,
      tapToPayLinks,
      invoiceCurrency,
      formatMoney,
      supportedCurrencies: SUPPORTED_CURRENCIES,
      ogTitle: ogFields.title || `Invoice ${invoice.invoice_number} — DecentInvoice`,
      ogDescription: ogFields.description || PUBLIC_INVOICE_OG_DEFAULT_DESCRIPTION,
      ogPath: `/invoices/${invoice.id}/preview-public`,
      noindex: true
    });
  } catch (err) {
    console.error('Public preview render failed:', err && err.message);
    res.redirect(`/invoices/${req.params.id}`);
  }
});

router.get('/:id/edit', requireAuth, async (req, res) => {
  try {
    const invoice = await db.getInvoiceById(req.params.id, req.session.user.id);
    if (!invoice) return res.redirect('/dashboard');
    const [user, recentClients] = await Promise.all([
      db.getUserById(req.session.user.id),
      loadRecentClients(req.session.user.id)
    ]);
    const currency = resolveInvoiceCurrency(invoice, user);
    const currencySymbol = getCurrencySymbol(currency);
    res.render('invoice-form', {
      title: 'Edit Invoice', invoice, supportedCurrencies: SUPPORTED_CURRENCIES, invoiceNumber: invoice.invoice_number,
      recentClients, user, flash: null,
      currency, currencySymbol,
      noindex: true
    });
  } catch (err) {
    res.redirect('/dashboard');
  }
});

router.post('/:id/edit', requireAuth, async (req, res) => {
  try {
    const originalInvoice = await db.getInvoiceById(req.params.id, req.session.user.id);
    if (!originalInvoice) {
      return res.redirect('/dashboard');
    }

    let items = [];
    try { items = JSON.parse(req.body.items); } catch (_) {}

    // Edit-path one-tap send shortcuts (Milestone 3 — first invoice created →
    // first invoice sent). Mirror POST /new + POST /quick create_and_* shape
    // so a freelancer editing a still-draft invoice collapses "Save changes →
    // land on /:id → tap send-banner button" into a single submit. Guarded on
    // the pre-update status being 'draft' so a forged action payload against a
    // sent/paid/overdue invoice is ignored server-side.
    const action = typeof req.body.action === 'string' ? req.body.action : '';
    const SEND_ACTIONS = new Set([
      'update_and_email', 'update_and_mailto',
      'update_and_sms', 'update_and_whatsapp'
    ]);
    const canSend = SEND_ACTIONS.has(action) && originalInvoice.status === 'draft';

    // Send-shortcut submits pin status='draft' on the update so the atomic
    // markInvoiceSentFromShareIntent flip below is the single source of
    // truth for the draft→sent transition. Regular submits keep the form-
    // supplied status, or the current one when the form does not send it.
    const requestedStatus = canSend ? 'draft' : (req.body.status || originalInvoice.status || 'draft');
    if (!ALLOWED_INVOICE_STATUSES.includes(requestedStatus)) {
      req.session.flash = { type: 'error', message: 'Invalid invoice status.' };
      return res.redirect(`/invoices/${req.params.id}/edit`);
    }

    const updated = await db.updateInvoice(req.params.id, req.session.user.id, {
      client_name: req.body.client_name,
      client_email: req.body.client_email || null,
      client_address: req.body.client_address || null,
      client_phone: normalizeClientPhone(req.body.client_phone),
      items,
      subtotal: parseFloat(req.body.subtotal) || 0,
      tax_rate: parseFloat(req.body.tax_rate) || 0,
      tax_amount: parseFloat(req.body.tax_amount) || 0,
      total: parseFloat(req.body.total) || 0,
      notes: req.body.notes || null,
      issued_date: req.body.issued_date,
      due_date: req.body.due_date || null,
      status: requestedStatus,
      currency: normalizeCurrencyCode(req.body.currency)
    });

    // Changing the total changes what is owed: the pay link has to follow,
    // and a total that payments already cover settles the invoice.
    if (updated && !canSend) {
      const coveredByPayments = ['sent', 'overdue'].includes(updated.status)
        && amountPaid(updated) > 0 && balanceDue(updated) === 0;
      if (coveredByPayments) {
        await db.updateInvoiceStatus(updated.id, req.session.user.id, 'paid');
        updated.status = 'paid';
      }
      if (updated.payment_link_url) {
        await ensurePayLink(db, updated, await db.getUserById(req.session.user.id));
      }
    }

    if (canSend && updated) {
      // Ensure the share surface has a public_token — a legacy draft created
      // before eager-mint may not yet have one attached.
      try {
        const token = await db.getOrCreatePublicToken(updated.id, req.session.user.id);
        if (token) updated.public_token = token;
      } catch (e) {
        console.error('Edit invoice public-token mint failed:', e && e.message);
      }

      const user = await db.getUserById(req.session.user.id);

      if (action === 'update_and_whatsapp') {
        const surface = updated.public_token ? buildShareSurfaceForInvoice(updated) : null;
        const url = surface && surface.shareIntents && surface.shareIntents.whatsapp;
        if (url) {
          try {
            await db.markInvoiceSentFromShareIntent(updated.id, req.session.user.id);
          } catch (e) {
            console.error('Edit invoice WhatsApp share-flip failed:', e && e.message);
          }
          triggerFirstSentCelebration(db, req.session.user.id, updated)
            .catch(e => console.error('First-sent celebration error:', e && e.message));
          req.session.flash = {
            type: 'success',
            message: `Invoice ${updated.invoice_number} updated and marked as sent — pick a WhatsApp contact to deliver the link.`
          };
          return res.redirect(url);
        }
        req.session.flash = {
          type: 'error',
          message: 'Invoice updated — tap WhatsApp below to share the link.'
        };
        return res.redirect(`/invoices/${updated.id}`);
      }

      if (action === 'update_and_sms') {
        const surface = updated.public_token ? buildShareSurfaceForInvoice(updated) : null;
        const url = surface && surface.shareIntents && surface.shareIntents.sms;
        if (url) {
          try {
            await db.markInvoiceSentFromShareIntent(updated.id, req.session.user.id);
          } catch (e) {
            console.error('Edit invoice SMS share-flip failed:', e && e.message);
          }
          triggerFirstSentCelebration(db, req.session.user.id, updated)
            .catch(e => console.error('First-sent celebration error:', e && e.message));
          req.session.flash = {
            type: 'success',
            message: `Invoice ${updated.invoice_number} updated and marked as sent — pick a contact in Messages to deliver the link.`
          };
          return res.redirect(url);
        }
        req.session.flash = {
          type: 'error',
          message: 'Invoice updated — tap SMS below to share the link.'
        };
        return res.redirect(`/invoices/${updated.id}`);
      }

      if (action === 'update_and_mailto') {
        // Gate on client_email so the resulting mailto: has a recipient. An
        // empty recipient defeats the shortcut and hides the atomic flip's
        // intent (draft→sent with no actual delivery path). Missing email
        // falls back to /:id so the user can add one and retry.
        const surface = (updated.public_token && updated.client_email)
          ? buildShareSurfaceForInvoice(updated) : null;
        const url = surface && surface.shareIntents && surface.shareIntents.mailto;
        if (url) {
          try {
            await db.markInvoiceSentFromShareIntent(updated.id, req.session.user.id);
          } catch (e) {
            console.error('Edit invoice mailto share-flip failed:', e && e.message);
          }
          triggerFirstSentCelebration(db, req.session.user.id, updated)
            .catch(e => console.error('First-sent celebration error:', e && e.message));
          req.session.flash = {
            type: 'success',
            message: `Invoice ${updated.invoice_number} updated and marked as sent — your email app has the message ready to send to ${updated.client_email}.`
          };
          return res.redirect(url);
        }
        req.session.flash = {
          type: 'error',
          message: 'Invoice updated — tap Email below to share the link.'
        };
        return res.redirect(`/invoices/${updated.id}`);
      }

      if (action === 'update_and_email') {
        // Pro/Agency server-side send via Resend. Free-tier forgery falls
        // through to the base redirect below — the view hides this button
        // for the free cohort but the route hard-gates on plan for safety.
        const canEmail = user
          && ['pro', 'business', 'agency'].includes(user.plan)
          && !!updated.client_email;
        if (canEmail) {
          let sendResult = null;
          try {
            sendResult = await emailInvoice(updated, user);
          } catch (e) {
            console.error('Edit invoice email send threw:', e && e.message);
          }
          if (sendResult && sendResult.ok === true) {
            try {
              await db.markInvoiceSentFromShareIntent(updated.id, req.session.user.id);
            } catch (e) {
              console.error('Edit invoice status flip failed:', e && e.message);
            }
            triggerFirstSentCelebration(db, req.session.user.id, updated)
              .catch(e => console.error('First-sent celebration error:', e && e.message));
            req.session.flash = {
              type: 'success',
              message: `Invoice ${updated.invoice_number} updated and emailed to ${updated.client_email}.`
            };
          } else {
            const reason = (sendResult && sendResult.reason) || 'send_failed';
            const copy = reason === 'not_configured'
              ? 'Invoice updated, but email delivery is not configured yet. Use the share buttons below to send it.'
              : 'Invoice updated, but the email could not be sent. Use the share buttons below to send it.';
            req.session.flash = { type: 'error', message: copy };
          }
        }
      }
    }

    res.redirect(`/invoices/${req.params.id}`);
  } catch (err) {
    console.error('Update invoice error:', err);
    res.redirect(`/invoices/${req.params.id}/edit`);
  }
});

// `return_to` lets a caller (e.g. the per-row Mark-paid button on the
// dashboard table) keep the freelancer on the dashboard after the flip
// instead of bouncing them into /invoices/:id. Hard-whitelisted against
// /invoices (the dashboard) and /invoices/<positive-int> (a single
// invoice page) as defence-in-depth against open-redirect tampering;
// anything else (incl. /admin, http(s)://…, //evil, javascript:) falls
// back to the legacy /invoices/:id redirect.
const STATUS_RETURN_TO_RE = /^\/invoices(?:\/[1-9][0-9]*)?$/;

router.post('/:id/status', requireAuth, async (req, res) => {
  const rawReturnTo = (req.body && typeof req.body.return_to === 'string')
    ? req.body.return_to.trim() : '';
  const safeReturnTo = STATUS_RETURN_TO_RE.test(rawReturnTo)
    ? rawReturnTo : `/invoices/${req.params.id}`;
  try {
    const newStatus = req.body.status;
    if (!ALLOWED_INVOICE_STATUSES.includes(newStatus)) {
      req.session.flash = { type: 'error', message: 'Invalid invoice status.' };
      return res.redirect(safeReturnTo);
    }
    const updated = await db.updateInvoiceStatus(req.params.id, req.session.user.id, newStatus);

    if (updated && newStatus === 'sent') {
      const user = await db.getUserById(req.session.user.id);
      if (user && ['pro', 'business', 'agency'].includes(user.plan)) {
        await ensurePayLink(db, updated, user);
        // Pro/Agency: send the invoice to the client by email. Fire-and-forget;
        // a Resend outage must never block the redirect or break the flow.
        if (updated.client_email && req.body.skip_email !== '1') {
          sendInvoiceEmail(updated, user)
            .then(r => {
              if (!r.ok && r.reason !== 'not_configured') {
                console.warn(`Invoice email to ${updated.client_email} failed:`, r.reason || r.error);
              }
            })
            .catch(e => console.error('Invoice email error:', e && e.message));
        }
      }
      // First-sent celebration email. Idempotent — only fires once per user,
      // on the very first non-seed invoice flipped to sent. Safe to call on
      // every status='sent' transition; the SQL guard collapses repeats.
      triggerFirstSentCelebration(db, req.session.user.id, updated)
        .catch(e => console.error('First-sent celebration error:', e && e.message));
    }

    if (updated && newStatus === 'paid') {
      const user = await db.getUserById(req.session.user.id);
      // Nothing is owed any more, so the pay link must stop taking money.
      if (updated.payment_link_url) await ensurePayLink(db, updated, user);
      announcePaid(db, updated, user);
    }

    req.session.flash = { type: 'success', message: `Invoice marked as ${newStatus}.` };
    res.redirect(safeReturnTo);
  } catch (err) {
    console.error('Status update error:', err);
    res.redirect(safeReturnTo);
  }
});

/*
 * Lazy-mints (or returns the existing) public share token for an invoice
 * and responds with the absolute /i/<token> URL the user pastes to their
 * client (#43). Open to every plan: a free user has no other in-app way
 * to deliver the invoice (no email-send, no Stripe payment link), so
 * gating the share URL was the activation funnel's biggest dead-end on
 * milestone 4. The public page still surfaces "Powered by DecentInvoice"
 * + the signup CTA on every share, and the pay-button gap on free-owner
 * pages is the upgrade pressure on every share-and-paid loop.
 * CSRF-protected via the shared middleware (POST methods require
 * X-CSRF-Token).
 */
router.post('/:id/share', requireAuth, async (req, res) => {
  try {
    const user = await db.getUserById(req.session.user.id);
    if (!user) return res.status(401).json({ error: 'auth_required' });
    const invoice = await db.getInvoiceById(req.params.id, req.session.user.id);
    if (!invoice) return res.status(404).json({ error: 'not_found' });
    const token = await db.getOrCreatePublicToken(invoice.id, req.session.user.id);
    if (!token) return res.status(500).json({ error: 'token_failed' });
    const surface = buildShareSurfaceForInvoice(
      Object.assign({}, invoice, { public_token: token })
    );
    if (!surface) return res.status(500).json({ error: 'token_failed' });
    res.set('Cache-Control', 'no-store');
    res.json({
      token,
      url: surface.url,
      shareIntents: surface.shareIntents,
      followUpIntents: surface.followUpIntents
    });
  } catch (err) {
    console.error('Share-link mint error:', err && err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

/*
 * Records that the freelancer clicked a share-intent button
 * (WhatsApp / SMS / Email / Copy) on /invoices/:id and atomically flips
 * the invoice from 'draft' to 'sent' if applicable (Milestone 3 — first
 * invoice created → first invoice sent). Counterpart to the client-view
 * auto-flip in recordPublicInvoiceView: the client-view path only fires
 * when the client opens the link, so any share that never gets opened
 * left the invoice stuck in 'draft' indefinitely — invisible to the
 * activation-funnel `sent_one` counter, kept tripping the stale-draft
 * prompt + email cron, and lied to the freelancer's dashboard about the
 * invoice's real state. The intent click is the strongest in-app
 * "definitely sent" signal we can observe on the freelancer side.
 * CSRF-protected via the shared middleware; intent kind is on a small
 * whitelist so a tampered request can't write arbitrary strings.
 * Idempotent — clicking a second time on an already-sent invoice is a
 * no-op success.
 */
const SHARE_INTENT_KINDS = new Set(['whatsapp', 'sms', 'email', 'copy', 'native', 'qr']);
router.post('/:id/share-intent', requireAuth, async (req, res) => {
  try {
    const intent = (req.body && typeof req.body.intent === 'string')
      ? req.body.intent.trim().toLowerCase() : '';
    if (!SHARE_INTENT_KINDS.has(intent)) {
      return res.status(400).json({ error: 'invalid_intent' });
    }
    const invoice = await db.getInvoiceById(req.params.id, req.session.user.id);
    if (!invoice) return res.status(404).json({ error: 'not_found' });
    const row = await db.markInvoiceSentFromShareIntent(invoice.id, req.session.user.id);
    if (!row) return res.status(500).json({ error: 'update_failed' });
    const flipped = invoice.status === 'draft' && row.status === 'sent';
    if (flipped) {
      // First-sent celebration. Idempotent at the SQL layer so safe to call
      // unconditionally on every flip from this surface.
      triggerFirstSentCelebration(db, req.session.user.id, invoice)
        .catch(e => console.error('First-sent celebration error:', e && e.message));
    }
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, status: row.status, flipped, intent });
  } catch (err) {
    console.error('Share-intent record error:', err && err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

/*
 * Bulk share-intent — the freelancer selects N draft rows on the dashboard
 * and fires one channel across the whole selection in a single gesture.
 * Milestone 3 (created → sent, the funnel's biggest drop-off). The per-row
 * "Send now" cluster already handles one draft at a time; bulk collapses N
 * clicks (open cluster → pick channel → confirm × N) into one click.
 *
 * Contract:
 *   Body: { ids: [id, id, ...], intent: 'copy'|'whatsapp'|'sms'|'email'|... }
 *   Ids are capped at BULK_SHARE_INTENT_MAX so a tampered request can't
 *   spray-flip the freelancer's whole history. Every id passes the same
 *   ownership + draft-only + has-public-token gates as the per-row route
 *   before its atomic flip; non-qualifying ids come back with an `error`
 *   in the results row so the UI can render a partial-success state
 *   ("copied 3 of 4 — one draft was already sent"). One first-sent
 *   celebration is fired for the whole batch (idempotent at the SQL layer
 *   so re-firing on a subsequent call is harmless).
 *
 * Response: { ok, count, flipped_count, results: [{id, ok, flipped, status, url, error?}] }
 */
const BULK_SHARE_INTENT_MAX = 25;
router.post('/bulk-share-intent', requireAuth, async (req, res) => {
  try {
    const intent = (req.body && typeof req.body.intent === 'string')
      ? req.body.intent.trim().toLowerCase() : '';
    if (!SHARE_INTENT_KINDS.has(intent)) {
      return res.status(400).json({ error: 'invalid_intent' });
    }
    const rawIds = (req.body && Array.isArray(req.body.ids)) ? req.body.ids : null;
    if (!rawIds || rawIds.length === 0) {
      return res.status(400).json({ error: 'no_ids' });
    }
    if (rawIds.length > BULK_SHARE_INTENT_MAX) {
      return res.status(400).json({ error: 'too_many_ids', limit: BULK_SHARE_INTENT_MAX });
    }
    const seen = new Set();
    const ids = [];
    for (const raw of rawIds) {
      const n = Number(raw);
      if (!Number.isInteger(n) || n <= 0) continue;
      const key = String(n);
      if (seen.has(key)) continue;
      seen.add(key);
      ids.push(n);
    }
    if (ids.length === 0) {
      return res.status(400).json({ error: 'no_valid_ids' });
    }

    const results = [];
    let flippedCount = 0;
    let firstCelebrationInvoice = null;
    for (const id of ids) {
      let invoice = null;
      try {
        invoice = await db.getInvoiceById(id, req.session.user.id);
      } catch (e) {
        results.push({ id, ok: false, error: 'lookup_failed' });
        continue;
      }
      if (!invoice) {
        results.push({ id, ok: false, error: 'not_found' });
        continue;
      }
      if (invoice.is_seed) {
        results.push({ id, ok: false, error: 'is_seed' });
        continue;
      }
      if (invoice.status !== 'draft') {
        results.push({ id, ok: false, error: 'not_draft', status: invoice.status });
        continue;
      }
      if (!invoice.public_token) {
        results.push({ id, ok: false, error: 'no_public_token' });
        continue;
      }
      const surface = buildShareSurfaceForInvoice(invoice);
      const url = (surface && surface.url) ? surface.url : '';
      if (!url) {
        results.push({ id, ok: false, error: 'no_share_url' });
        continue;
      }
      let row = null;
      try {
        row = await db.markInvoiceSentFromShareIntent(invoice.id, req.session.user.id);
      } catch (e) {
        results.push({ id, ok: false, error: 'update_failed' });
        continue;
      }
      if (!row) {
        results.push({ id, ok: false, error: 'update_failed' });
        continue;
      }
      const flipped = invoice.status === 'draft' && row.status === 'sent';
      if (flipped) {
        flippedCount += 1;
        if (!firstCelebrationInvoice) firstCelebrationInvoice = invoice;
      }
      results.push({
        id,
        ok: true,
        flipped,
        status: row.status,
        url,
        invoice_number: invoice.invoice_number || '',
        client_name: invoice.client_name || '',
        total: Number(invoice.total) || 0
      });
    }

    if (firstCelebrationInvoice) {
      // Idempotent at the SQL layer — fires the celebration once for the
      // whole batch. If any of the freelancer's earlier sends already
      // triggered it, the DB no-ops.
      triggerFirstSentCelebration(db, req.session.user.id, firstCelebrationInvoice)
        .catch(e => console.error('First-sent celebration error (bulk):', e && e.message));
    }

    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      count: results.length,
      flipped_count: flippedCount,
      intent,
      results
    });
  } catch (err) {
    console.error('Bulk share-intent error:', err && err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

/*
 * Bulk server-side "Email now" — Pro/Agency freelancers select N draft rows
 * on the dashboard and fire one real Resend delivery + one atomic draft→sent
 * flip per selected id in a single click. The single-row analogue is
 * POST /invoices/:id/email-client; this is the batched form for the same
 * bulk-select bar as /invoices/bulk-share-intent (which only copies the
 * share URLs and marks sent). Same eligibility gates as the per-row route
 * are applied per id, so non-qualifying rows return an `error` string
 * instead of mutating state or leaking cross-tenant data.
 *
 * Plan gate: Pro or Agency (free returns 402 as defence-in-depth — the
 * dashboard view already hides the button for free users). Idempotent on
 * already-sent invoices (still re-sends the email, no double-flip). One
 * first-sent celebration for the whole batch (idempotent at the SQL layer).
 *
 * Response: { ok, count, sent_count, flipped_count,
 *             results: [{id, ok, flipped, status, sent_to, message_id, error?}] }
 */
const BULK_EMAIL_CLIENTS_MAX = 25;
router.post('/bulk-email-clients', requireAuth, async (req, res) => {
  try {
    const user = await db.getUserById(req.session.user.id);
    if (!user) return res.status(401).json({ error: 'unauthorized' });
    if (!PAID_PLANS.has(user.plan)) {
      return res.status(402).json({ error: 'plan_locked' });
    }
    const rawIds = (req.body && Array.isArray(req.body.ids)) ? req.body.ids : null;
    if (!rawIds || rawIds.length === 0) {
      return res.status(400).json({ error: 'no_ids' });
    }
    if (rawIds.length > BULK_EMAIL_CLIENTS_MAX) {
      return res.status(400).json({ error: 'too_many_ids', limit: BULK_EMAIL_CLIENTS_MAX });
    }
    const seen = new Set();
    const ids = [];
    for (const raw of rawIds) {
      const n = Number(raw);
      if (!Number.isInteger(n) || n <= 0) continue;
      const key = String(n);
      if (seen.has(key)) continue;
      seen.add(key);
      ids.push(n);
    }
    if (ids.length === 0) {
      return res.status(400).json({ error: 'no_valid_ids' });
    }

    const results = [];
    let sentCount = 0;
    let flippedCount = 0;
    let firstCelebrationInvoice = null;
    for (const id of ids) {
      let invoice = null;
      try {
        invoice = await db.getInvoiceById(id, req.session.user.id);
      } catch (e) {
        results.push({ id, ok: false, error: 'lookup_failed' });
        continue;
      }
      if (!invoice) {
        results.push({ id, ok: false, error: 'not_found' });
        continue;
      }
      if (invoice.is_seed) {
        results.push({ id, ok: false, error: 'is_seed' });
        continue;
      }
      if (invoice.status !== 'draft') {
        results.push({ id, ok: false, error: 'not_draft', status: invoice.status });
        continue;
      }
      if (!invoice.client_email) {
        results.push({ id, ok: false, error: 'no_client_email' });
        continue;
      }

      let sendResult = null;
      try {
        sendResult = await emailInvoice(invoice, user);
      } catch (e) {
        console.error('Bulk email send throw:', e && e.message);
        results.push({ id, ok: false, error: 'send_failed' });
        continue;
      }
      if (!sendResult || sendResult.ok !== true) {
        const reason = (sendResult && sendResult.reason) || 'send_failed';
        results.push({ id, ok: false, error: reason });
        continue;
      }
      sentCount += 1;

      let row = null;
      try {
        row = await db.markInvoiceSentFromShareIntent(invoice.id, req.session.user.id);
      } catch (e) {
        console.error('Bulk email status flip failed:', e && e.message);
      }
      const newStatus = (row && row.status) || invoice.status;
      const flipped = invoice.status === 'draft' && newStatus === 'sent';
      if (flipped) {
        flippedCount += 1;
        if (!firstCelebrationInvoice) firstCelebrationInvoice = invoice;
      }
      results.push({
        id,
        ok: true,
        flipped,
        status: newStatus,
        sent_to: invoice.client_email,
        message_id: (sendResult && sendResult.id) || null,
        invoice_number: invoice.invoice_number || '',
        client_name: invoice.client_name || '',
        total: Number(invoice.total) || 0
      });
    }

    if (firstCelebrationInvoice) {
      // Idempotent at the SQL layer — fires exactly once per whole batch.
      triggerFirstSentCelebration(db, req.session.user.id, firstCelebrationInvoice)
        .catch(e => console.error('First-sent celebration error (bulk email):', e && e.message));
    }

    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      count: results.length,
      sent_count: sentCount,
      flipped_count: flippedCount,
      results
    });
  } catch (err) {
    console.error('Bulk email-clients error:', err && err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

/*
 * One-tap server-side "Send by email" for Pro/Agency users on /invoices/:id
 * (Milestone 3 — first invoice created → first invoice sent). The existing
 * share-intent buttons all hand off to a native app (WhatsApp / Messages /
 * mailto: / OS share sheet) and rely on the user to actually hit send in
 * that other app. This endpoint short-circuits the round-trip: server
 * sends the invoice email directly via Resend (lib/email.sendInvoiceEmail)
 * and atomically flips draft → sent in the same request. One tap, real
 * delivery, no second app.
 *
 * Gates:
 *   - Auth + ownership (db.getInvoiceById's WHERE user_id filter)
 *   - Pro or Agency plan (free users see the existing pro-lock copy
 *     instead of this button — the route still hard-rejects with 402 as a
 *     defence-in-depth measure against a tampered request)
 *   - invoice.client_email present (lib.sendInvoiceEmail returns
 *     no_client_email otherwise; we surface that as a 400 so the UI can
 *     prompt the user to add a client email to the invoice)
 *
 * On success the response carries the same { flipped, status } shape as
 * /share-intent so the client-side handler can update the status badge.
 * The atomic flip uses the same markInvoiceSentFromShareIntent helper —
 * race-safe against the client-view auto-flip or a concurrent explicit
 * Mark-as-Sent. Idempotent on already-sent invoices (still re-sends the
 * email; the freelancer may have hit "client didn't receive it, send
 * again" — that's a feature, not a bug).
 */
router.post('/:id/email-client', requireAuth, async (req, res) => {
  try {
    const user = await db.getUserById(req.session.user.id);
    if (!user) return res.status(401).json({ error: 'unauthorized' });
    if (!PAID_PLANS.has(user.plan)) {
      return res.status(402).json({ error: 'plan_locked' });
    }
    const invoice = await db.getInvoiceById(req.params.id, req.session.user.id);
    if (!invoice) return res.status(404).json({ error: 'not_found' });
    if (!invoice.client_email) {
      return res.status(400).json({ error: 'no_client_email' });
    }

    const sendResult = await emailInvoice(invoice, user);
    if (!sendResult || sendResult.ok !== true) {
      const reason = (sendResult && sendResult.reason) || 'send_failed';
      const status = reason === 'not_configured' ? 503 : 502;
      return res.status(status).json({ error: reason });
    }

    // Atomic draft → sent flip (idempotent on already-sent invoices).
    let row = null;
    try {
      row = await db.markInvoiceSentFromShareIntent(invoice.id, req.session.user.id);
    } catch (e) {
      console.error('email-client status flip failed:', e && e.message);
    }
    const newStatus = (row && row.status) || invoice.status;
    const flipped = invoice.status === 'draft' && newStatus === 'sent';

    if (flipped) {
      // First-sent celebration. Idempotent at the SQL layer.
      triggerFirstSentCelebration(db, req.session.user.id, invoice)
        .catch(e => console.error('First-sent celebration error:', e && e.message));
    }

    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      status: newStatus,
      flipped,
      sent_to: invoice.client_email,
      message_id: sendResult.id || null
    });
  } catch (err) {
    console.error('email-client send error:', err && err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

/*
 * Self-test send (Milestone 3 — first invoice created → first invoice
 * sent). Sends the exact same email the client would receive, but to the
 * authenticated freelancer's own inbox, so they can verify how it renders
 * in their real mail client (Gmail / Apple Mail / Outlook) before tapping
 * "send to client". Removes the dominant pre-send anxiety beat ("I don't
 * know what this actually looks like to them") that survives the static
 * iframe preview at /invoices/:id/preview-email.
 *
 * Distinctions from /:id/email-client:
 *   - No plan gate. ALL plans (free / trial / pro / agency) can test-send
 *     to themselves. Activation is the goal; we don't want to gate the
 *     de-anxiety surface that converts drafts to sends.
 *   - No client_email requirement. The recipient is hardcoded to the
 *     freelancer's own user.email — they can verify the email even mid-
 *     edit before adding a client email to the invoice.
 *   - No status flip. The invoice stays in draft. This is a preview, not
 *     a delivery.
 *   - No first-sent celebration. This is not the user's first send.
 *   - No payment-link auto-creation. The invoice is unchanged.
 *
 * Auth + ownership-gated (db.getInvoiceById's user_id filter). The send
 * targets owner.email (hardcoded in lib/email.sendInvoiceTestEmail) so no
 * spam vector exists — an authenticated user can only test-send to their
 * own registered address.
 */
router.post('/:id/email-self', requireAuth, async (req, res) => {
  try {
    const user = await db.getUserById(req.session.user.id);
    if (!user) return res.status(401).json({ error: 'unauthorized' });
    if (!user.email) return res.status(400).json({ error: 'no_owner_email' });
    const invoice = await db.getInvoiceById(req.params.id, req.session.user.id);
    if (!invoice) return res.status(404).json({ error: 'not_found' });

    const sendResult = await sendInvoiceTestEmail(invoice, user);
    if (!sendResult || sendResult.ok !== true) {
      const reason = (sendResult && sendResult.reason) || 'send_failed';
      const status = reason === 'not_configured' ? 503 : 502;
      return res.status(status).json({ error: reason });
    }

    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      sent_to: user.email,
      message_id: sendResult.id || null
    });
  } catch (err) {
    console.error('email-self send error:', err && err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

/*
 * Server-sent payment reminder (Milestone 4 — first sent → first paid).
 * The dashboard's existing follow-up clusters (overdue prompt,
 * client-viewed-followup, sent-not-viewed, per-row table popover) all use
 * mailto:/sms:/whatsapp: deep-links that hand off to the user's local
 * mail/SMS client. On mobile — especially iOS without a default mail
 * account configured — those handoffs frequently dead-end, and the
 * freelancer closes the dashboard without ever firing the chase. This
 * fires a polite, mobile-friendly reminder from our Resend infrastructure:
 * works on every device, every time.
 *
 * No plan gate. M4 closer; activation/recovery is the goal — gating this
 * behind Pro would suppress exactly the surface that converts more sent
 * invoices into paid ones, which IS the upgrade-justifying outcome. Free
 * plan caps at 3 invoices, so abuse vector (mass spam from an attacker
 * account) is naturally bounded.
 *
 * Cooldown: 48h per invoice, enforced atomically at the DB layer by
 * markInvoiceReminderSent. UI surfaces a 48h-disabled state after a
 * successful send. Re-sendable indefinitely after the cooldown so a
 * 30-day-overdue invoice can be chased weekly.
 *
 * Status gate: status IN ('sent','overdue'). Reminding a client about a
 * draft (they've never seen it) or a paid invoice (it's settled) is a
 * relationship-damaging bug. The DB UPDATE itself enforces this; the
 * route layer also checks for a clean 400 response rather than a silent
 * cooldown-shaped null.
 *
 * Spam vector: the recipient is invoice.client_email (the freelancer's
 * own client) and the From/Reply-To carry the freelancer's identity. An
 * authenticated user can only fire reminders to email addresses they
 * already put on their own invoices. Cross-tenant ids 404 via the
 * user_id filter on getInvoiceById and on the UPDATE.
 */
router.post('/:id/send-reminder', requireAuth, async (req, res) => {
  try {
    const user = await db.getUserById(req.session.user.id);
    if (!user) return res.status(401).json({ error: 'unauthorized' });
    const invoice = await db.getInvoiceById(req.params.id, req.session.user.id);
    if (!invoice) return res.status(404).json({ error: 'not_found' });
    if (invoice.is_seed) return res.status(400).json({ error: 'is_seed' });
    if (invoice.status !== 'sent' && invoice.status !== 'overdue') {
      return res.status(400).json({ error: 'wrong_status', status: invoice.status });
    }
    const clientEmail = typeof invoice.client_email === 'string'
      ? invoice.client_email.trim() : '';
    if (!clientEmail) return res.status(400).json({ error: 'no_client_email' });

    // Stamp first — atomic cooldown check. A concurrent double-tap races on
    // the UPDATE and exactly one wins; the other gets null back and returns
    // the cooldown response without firing a duplicate email.
    let stamped;
    try {
      stamped = await db.markInvoiceReminderSent(invoice.id, user.id);
    } catch (e) {
      console.error('send-reminder stamp threw:', e && e.message);
      return res.status(500).json({ error: 'server_error' });
    }
    if (!stamped) {
      return res.status(429).json({ error: 'cooldown' });
    }

    let sendResult;
    try {
      await ensurePayLink(db, invoice, user);
      sendResult = await sendPaymentReminderEmail({ ...invoice, client_email: clientEmail }, user);
    } catch (e) {
      console.error('send-reminder send threw:', e && e.message);
      sendResult = { ok: false, reason: 'error', error: e && e.message };
    }
    if (!sendResult || sendResult.ok !== true) {
      // Unstamp so the user can retry once the underlying issue clears
      // (Resend not_configured, transient throw). Without the unstamp the
      // 48h cooldown would lock the invoice out of all reminder attempts
      // because of a one-off Resend hiccup.
      try {
        await db.query(
          'UPDATE invoices SET last_reminder_email_at = NULL WHERE id = $1 AND user_id = $2',
          [invoice.id, user.id]
        );
      } catch (e) {
        console.error('send-reminder unstamp failed:', e && e.message);
      }
      const reason = (sendResult && sendResult.reason) || 'send_failed';
      const status = reason === 'not_configured' ? 503 : 502;
      return res.status(status).json({ error: reason });
    }

    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      sent_to: clientEmail,
      message_id: sendResult.id || null,
      last_reminder_email_at: stamped.last_reminder_email_at || null
    });
  } catch (err) {
    console.error('send-reminder error:', err && err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

router.post('/:id/delete', requireAuth, async (req, res) => {
  try {
    await db.deleteInvoice(req.params.id, req.session.user.id);
    req.session.flash = { type: 'success', message: 'Invoice deleted.' };
    res.redirect('/dashboard');
  } catch (err) {
    res.redirect('/dashboard');
  }
});

/*
 * One-click duplicate: clones an owned invoice as a fresh draft so the
 * user can start from a populated form (client/items/notes/tax) instead
 * of a blank page. Most-leverage on Milestone 2 (the seed sample is the
 * obvious thing to clone-and-customize for a real client) and on repeat
 * invoicing (same client, slightly different work — the second invoice
 * onward is dramatically faster). Redirects to /edit so the user lands
 * directly in the form, customizes, and saves.
 *
 * Free-tier limit applies — duplicating a 3rd-real-invoice on the free
 * plan bounces to the limit page exactly like POST /invoices/new.
 * Cross-tenant ids no-op at the DB layer (INSERT…SELECT WHERE user_id
 * filter) and surface as a /dashboard redirect.
 */
router.post('/:id/duplicate', requireAuth, async (req, res) => {
  try {
    const user = await db.getUserById(req.session.user.id);
    if (!user) return res.redirect('/auth/login');
    if (user.plan === 'free' && user.invoice_count >= FREE_LIMIT) {
      return res.redirect('/invoices?limit_hit=1');
    }
    const source = await db.getInvoiceById(req.params.id, req.session.user.id);
    if (!source) return res.redirect('/dashboard');

    // Two-variant duplicate (Milestone 2 lever). `client_scope=new_client`
    // clones the invoice's items/notes/tax/currency but blanks the client
    // fields on the new draft so a freelancer duplicating a template (or
    // the seed sample) for a DIFFERENT client doesn't have to erase the
    // old client_name / client_email / client_address before typing the
    // new one. Any other value falls back to the classic same-client
    // duplicate — a strict whitelist so a URL-tampered value is safe.
    const clearClient = !!(req.body && req.body.client_scope === 'new_client');

    const invoice_number = await db.getNextInvoiceNumber(req.session.user.id);
    const today = new Date();
    const issued_date = today.toISOString().split('T')[0];
    const paymentTermsDays = resolvePaymentTermsDays(user);
    const due_date = new Date(today.getTime() + paymentTermsDays * 86400000).toISOString().split('T')[0];

    const created = await db.duplicateInvoice(source.id, req.session.user.id, {
      invoice_number, issued_date, due_date, clearClient
    });
    if (!created) return res.redirect('/dashboard');

    req.session.user.invoice_count = (req.session.user.invoice_count || 0) + 1;
    req.session.flash = {
      type: 'success',
      message: clearClient
        ? 'Duplicated with items and notes only — add your new client on the left, then send it.'
        : 'Duplicated as a new draft — update the client and items, then mark it sent.'
    };
    return res.redirect(`/invoices/${created.id}/edit`);
  } catch (err) {
    console.error('Duplicate invoice error:', err && err.message);
    return res.redirect(`/invoices/${req.params.id}`);
  }
});

async function onboardingDismissHandler(req, res) {
  try {
    if (!req.session || !req.session.user) return res.redirect('/auth/login');
    await db.dismissOnboarding(req.session.user.id);
    req.session.user = { ...req.session.user, onboarding_dismissed: true };
  } catch (err) {
    console.error('Onboarding dismiss error:', err);
  }
  return res.redirect('/invoices');
}

module.exports = router;
module.exports.buildOnboardingState = buildOnboardingState;
module.exports.buildInvoiceLimitProgress = buildInvoiceLimitProgress;
module.exports.buildRecentRevenueCard = buildRecentRevenueCard;
module.exports.buildAnnualUpgradePrompt = buildAnnualUpgradePrompt;
module.exports.buildStaleDraftPrompt = buildStaleDraftPrompt;
module.exports.buildClientViewedFollowupPrompt = buildClientViewedFollowupPrompt;
module.exports.buildRecentViewPrompt = buildRecentViewPrompt;
module.exports.RECENT_VIEW_WINDOW_MINUTES = RECENT_VIEW_WINDOW_MINUTES;
module.exports.buildSentNotViewedPrompt = buildSentNotViewedPrompt;
module.exports.buildOverduePrompt = buildOverduePrompt;
module.exports.buildPaymentClaimPrompt = buildPaymentClaimPrompt;
module.exports.buildFirstRealInvoicePrompt = buildFirstRealInvoicePrompt;
module.exports.buildClientViewStatusCard = buildClientViewStatusCard;
module.exports.buildPaidNextInvoiceCard = buildPaidNextInvoiceCard;
module.exports.buildOverdueInvoiceCard = buildOverdueInvoiceCard;
module.exports.buildFreshDraftPrompt = buildFreshDraftPrompt;
module.exports.FRESH_DRAFT_MAX_AGE_HOURS = FRESH_DRAFT_MAX_AGE_HOURS;
module.exports.buildRepeatClientPrompt = buildRepeatClientPrompt;
module.exports.buildPaymentInstructionsPrompt = buildPaymentInstructionsPrompt;
module.exports.buildRecentClientsQuickPicker = buildRecentClientsQuickPicker;
module.exports.readClientPrefillFromQuery = readClientPrefillFromQuery;
module.exports.RECENT_CLIENTS_PICKER_MAX = RECENT_CLIENTS_PICKER_MAX;
module.exports.buildTableFollowUpIntents = buildTableFollowUpIntents;
module.exports.buildTableSendIntents = buildTableSendIntents;
module.exports.buildPendingQuickInvoiceBanner = buildPendingQuickInvoiceBanner;
module.exports.readPendingQuickInvoice = readPendingQuickInvoice;
module.exports.normalizePendingQuickInvoiceInput = normalizePendingQuickInvoiceInput;
module.exports.loadOldestStaleDraft = loadOldestStaleDraft;
module.exports.loadOldestClientViewedUnpaid = loadOldestClientViewedUnpaid;
module.exports.loadMostRecentlyViewedUnpaid = loadMostRecentlyViewedUnpaid;
module.exports.loadOldestSentNotViewed = loadOldestSentNotViewed;
module.exports.loadOldestOverdueInvoice = loadOldestOverdueInvoice;
module.exports.loadOldestPendingPaymentClaim = loadOldestPendingPaymentClaim;
module.exports.onboardingDismissHandler = onboardingDismissHandler;
module.exports.ALLOWED_INVOICE_STATUSES = ALLOWED_INVOICE_STATUSES;
module.exports.FREE_LIMIT = FREE_LIMIT;
module.exports.RECENT_REVENUE_WINDOWS = RECENT_REVENUE_WINDOWS;
module.exports.BULK_EMAIL_CLIENTS_MAX = BULK_EMAIL_CLIENTS_MAX;

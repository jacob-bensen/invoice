require('dotenv').config({ quiet: true });
const express = require('express');
const compression = require('compression');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const path = require('path');
const { pool } = require('./db');

const authRoutes = require('./routes/auth');
const invoiceRoutes = require('./routes/invoices');
const paymentRoutes = require('./routes/payments');
const recurringRoutes = require('./routes/recurring');
const clientRoutes = require('./routes/clients');
const billingRoutes = require('./routes/billing');
const landingRoutes = require('./routes/landing');
const shareRoutes = require('./routes/share');
const adminRoutes = require('./routes/admin');
const unsubscribeRoutes = require('./routes/unsubscribe');
const { csrfProtection } = require('./middleware/csrf');
const { securityHeaders } = require('./middleware/security-headers');
const { requireAuth } = require('./middleware/auth');
const { formatTrialCountdown } = require('./lib/html');
const { getCompetitorPricing } = require('./lib/competitor-pricing');
const { bumpLastLoginMiddleware } = require('./lib/last-login');
const { db } = require('./db');
const { assetUrl, assetsBuilt } = require('./lib/assets');

const app = express();

// Heroku (and every similar host) terminates TLS at a proxy. Without this
// Express sees plain HTTP, express-session refuses to set the Secure session
// cookie in production, and nobody can log in. It also gives the rate limiter
// the client's address instead of the proxy's.
app.set('trust proxy', 1);

app.locals.asset = assetUrl;

app.use(securityHeaders());
app.use(compression());

if (process.env.NODE_ENV === 'production' && !process.env.SESSION_SECRET) {
  throw new Error('SESSION_SECRET must be set in production. Refusing to start with a predictable default.');
}

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use('/assets', express.static(path.join(__dirname, 'public', 'assets'), {
  immutable: process.env.NODE_ENV === 'production',
  maxAge: process.env.NODE_ENV === 'production' ? '1y' : 0
}));
app.use(express.static(path.join(__dirname, 'public')));

// Uptime / load-balancer probe. Before the session middleware so it never
// creates a session row.
app.get('/healthz', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  } catch (_) {
    res.status(503).json({ ok: false });
  }
});

// Stripe webhook needs raw body — mount before json parser
app.use('/billing/webhook', express.raw({ type: 'application/json' }));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
// Express 5 leaves req.body undefined when a request carries no body.
app.use((req, res, next) => {
  req.body ??= {};
  next();
});

app.use(session({
  store: new pgSession({ pool, tableName: 'session', createTableIfMissing: true }),
  secret: process.env.SESSION_SECRET || 'dev-secret-change-in-production',
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: process.env.NODE_ENV === 'production',
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000
  }
}));

app.use((req, res, next) => {
  res.locals.user = req.session.user || null;
  res.locals.currentPath = req.path;
  // Global nav trial-countdown pill (INTERNAL_TODO #106). Persistent across
  // every authed page so trial urgency is not confined to the dashboard
  // banner. Reads from session.user.trial_ends_at (populated on login /
  // register / dashboard refresh) — no extra DB hit per request.
  res.locals.trialCountdown = req.session.user
    ? formatTrialCountdown(req.session.user.trial_ends_at)
    : null;
  // Referral attribution capture (#49). When a visitor arrives via
  // `?ref=<code>`, stash the code in the session so /auth/register can
  // attach users.referrer_id at signup. Hex-only, length-capped — anything
  // else is ignored to avoid storing garbage in the session table. Only
  // set when not already present, so a user clicking around multiple
  // referral links keeps the first attribution they arrived under.
  if (req.query && typeof req.query.ref === 'string' && !req.session.referral_code) {
    const code = req.query.ref.trim();
    if (/^[a-f0-9]{8,32}$/i.test(code)) {
      req.session.referral_code = code;
    }
  }
  // Signup-source attribution. Captures `?utm_source=<token>` into the
  // session so /auth/register can persist it on users.signup_source. The
  // whitelist regex matches the db.attachSignupSource validator exactly —
  // alnum + `.`, `_`, `-` up to 32 chars (covers `google`, `twitter`,
  // `freelance-developer-niche`, `appsumo-2026`, etc.). First-touch
  // sticky: a visitor who lands on a niche page via one channel then
  // clicks a competing utm-tagged link before registering keeps the
  // original attribution. The session row is small (≤32 chars) and is
  // cleared on register in routes/auth.js whether or not the persist
  // succeeded, so a stale value can't leak across an account-switching
  // browser session.
  if (req.query && typeof req.query.utm_source === 'string' && !req.session.signup_source) {
    const src = req.query.utm_source.trim().slice(0, 32);
    if (/^[A-Za-z0-9._-]{1,32}$/.test(src)) {
      req.session.signup_source = src;
    }
  }
  next();
});

// Throttled `users.last_login_at` bump for authenticated requests. Fires
// fire-and-forget; never blocks the request. The 4-hour stale window
// ensures a session that lives across multiple days bumps once per visit
// without spamming UPDATE on every page load, and the immediate post-signup
// dashboard load doesn't pre-satisfy a "returned" funnel gate. Placed
// before csrfProtection so an unauthenticated user's missing-CSRF 403 still
// doesn't run the bump (the gate is req.session.user inside the middleware).
app.use(bumpLastLoginMiddleware({ db }));

app.use(csrfProtection);

app.get('/', (req, res) => {
  if (req.session.user) return res.redirect('/dashboard');
  res.render('index', {
    title: 'DecentInvoice — Get Paid Faster',
    competitorPricing: getCompetitorPricing(),
    ogTitle: 'DecentInvoice — Professional invoices in 60 seconds',
    ogDescription: 'Send invoices freelancers can pay in one click. Free to start, $12/mo for Pro. 7-day free trial, no credit card.',
    ogPath: '/'
  });
});

app.get('/dashboard', (req, res) => {
  if (!req.session.user) return res.redirect('/auth/login');
  res.redirect('/invoices');
});

app.post('/onboarding/dismiss', requireAuth, invoiceRoutes.onboardingDismissHandler);

app.use('/auth', authRoutes);
app.use('/invoices', invoiceRoutes);
app.use('/invoices', paymentRoutes);
app.use('/recurring', recurringRoutes);
app.use('/clients', clientRoutes);
app.use('/billing', billingRoutes);
app.use('/admin', adminRoutes);
app.use('/unsubscribe', unsubscribeRoutes);
app.use('/', shareRoutes);
app.use('/', landingRoutes);

app.get('/sitemap.xml', (req, res) => {
  const host = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
  const lastmod = new Date().toISOString().split('T')[0];
  const staticUrls = ['/', '/auth/register', '/auth/login'];
  const nicheUrls = landingRoutes.listNiches().map((n) => n.url);
  const legalUrls = landingRoutes.listLegalPages().map((p) => p.path);
  const urls = [...staticUrls, ...nicheUrls, ...legalUrls].map((p) => {
    const priority = p === '/' ? '1.0' : '0.8';
    return `  <url>\n    <loc>${host}${p}</loc>\n    <lastmod>${lastmod}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>${priority}</priority>\n  </url>`;
  }).join('\n');
  res.set('Content-Type', 'application/xml');
  res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`);
});

// robots.txt — instructs crawlers to index the marketing surface and avoid the
// authed/transactional surface. The sitemap pointer uses APP_URL when set so
// crawlers fetch the absolute URL rather than the request host (avoids cases
// where the app is reachable via a Heroku herokuapp.com URL and a custom
// domain — both sitemap copies should point to the canonical host).
app.get('/robots.txt', (req, res) => {
  const host = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
  const lines = [
    'User-agent: *',
    'Allow: /',
    'Disallow: /auth/',
    'Disallow: /billing/',
    'Disallow: /invoices/',
    'Disallow: /settings',
    'Disallow: /dashboard',
    'Disallow: /onboarding/',
    'Disallow: /admin/',
    '',
    `Sitemap: ${host.replace(/\/+$/, '')}/sitemap.xml`,
    ''
  ].join('\n');
  res.set('Content-Type', 'text/plain; charset=utf-8');
  res.send(lines);
});

// Friendly 404 page. A silent redirect to '/' was a dead-end — the user had no
// signal they'd hit a stale or mistyped link, and Google saw a 302 redirect
// instead of a 404 (which slowed deindexing of removed URLs). The 404 status
// also pairs correctly with the meta-noindex tag in head.ejs for authed paths.
app.use((req, res) => {
  res.status(404);
  const homeHref = req.session && req.session.user ? '/invoices' : '/';
  const homeLabel = req.session && req.session.user ? 'Back to your invoices' : 'Go to home page';
  res.render('not-found', {
    title: 'Page not found — DecentInvoice',
    homeHref,
    homeLabel,
    noindex: true
  });
});

// Anything a route did not handle itself. Never shows internals to the user.
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error('Unhandled error:', err);
  if (res.headersSent) return next(err);
  res.status(status);
  if (req.accepts(['html', 'json']) === 'json') {
    return res.json({ ok: false, error: status >= 500 ? 'server_error' : 'bad_request' });
  }
  res.render('error', { title: 'Something went wrong — DecentInvoice', user: null, noindex: true });
});

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, (err) => {
  if (err) throw err;
  console.log(`DecentInvoice running on port ${PORT}`);
  if (!assetsBuilt()) {
    console.warn('public/assets is missing, so pages will be unstyled. Run `npm run build`.');
  }
  if (process.env.NODE_ENV !== 'test') require('./jobs').startJobs();
});

// Let in-flight requests finish when the host restarts the process.
function shutdown() {
  server.close(() => pool.end().finally(() => process.exit(0)));
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// Starts a signed-in session under a new session id, so an id someone planted
// in the browser before sign-in never becomes a logged-in one.
async function signIn(req, user) {
  if (typeof req.session.regenerate === 'function') {
    await new Promise((resolve, reject) => {
      req.session.regenerate((err) => (err ? reject(err) : resolve()));
    });
  }
  req.session.user = {
    id: user.id,
    email: user.email,
    name: user.name,
    plan: user.plan,
    invoice_count: user.invoice_count,
    subscription_status: user.subscription_status || null,
    trial_ends_at: user.trial_ends_at || null
  };
  // Save before the caller redirects. Otherwise the browser can follow the
  // redirect before the session is stored and arrive signed out.
  if (typeof req.session.save === 'function') {
    await new Promise((resolve, reject) => {
      req.session.save((err) => (err ? reject(err) : resolve()));
    });
  }
}

module.exports = { signIn };

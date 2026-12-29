'use strict';

/*
 * Fills a development database with three demo accounts (password
 * "password123"): pro@demo.test, free@demo.test and new@demo.test.
 * Re-running replaces them. Refuses to run in production.
 */
if (process.env.NODE_ENV === 'production') {
  console.error('Refusing to seed demo data in production.');
  process.exit(1);
}

const bcrypt = require('bcrypt');
const crypto = require('crypto');
const { pool, db } = require('../db');

const DAY = 86400000;
const CLIENTS = [
  ['Northwind Labs', 'ap@northwind.example', 1850],
  ['Harbor Coffee Co.', 'ops@harborcoffee.example', 3200],
  ['Atlas Architects', 'billing@atlas.example', 940],
  ['Juniper Health', 'finance@juniper.example', 5400],
  ['Oakline Films', 'hi@oakline.example', 2275]
];
const PRO = ['draft', 'sent', 'overdue', 'paid', 'paid', 'sent', 'paid', 'paid', 'paid', 'draft', 'paid', 'paid', 'paid', 'paid', 'paid'];
const FREE = ['draft', 'sent'];

const isoIn = (days) => new Date(Date.now() + days * DAY).toISOString().slice(0, 10);

async function seedInvoices(userId, statuses) {
  const created = [];
  for (const [i, status] of statuses.entries()) {
    const [client, email, base] = CLIENTS[i % CLIENTS.length];
    const age = i * 12;
    const subtotal = base + i * 35;
    const tax = Math.round(subtotal * 8) / 100;
    const invoice = await db.createInvoice({
      user_id: userId,
      invoice_number: `INV-${new Date().getFullYear()}-${String(statuses.length - i + 1).padStart(4, '0')}`,
      client_name: client,
      client_email: email,
      client_address: '12 Main Street\nPortland, OR',
      items: [
        { description: 'Design sprint', quantity: 1, unit_price: subtotal - 400 },
        { description: 'Art direction (hours)', quantity: 4, unit_price: 100 }
      ],
      subtotal, tax_rate: 8, tax_amount: tax, total: subtotal + tax,
      notes: 'Thank you for your business.',
      issued_date: new Date(Date.now() - age * DAY),
      due_date: new Date(Date.now() + (status === 'overdue' ? -9 : status === 'sent' ? 14 : 30 - age) * DAY)
    });
    const at = new Date(Date.now() - age * DAY);
    await pool.query('UPDATE invoices SET status = $2, created_at = $3, updated_at = $3, paid_at = $4 WHERE id = $1', [invoice.id, status, at, status === 'paid' ? new Date(Date.now() - Math.max(1, age - 11) * DAY) : null]);
    if (status !== 'draft') {
      await pool.query(
        `UPDATE invoices SET public_token = $2, view_count = 2, first_viewed_at = NOW() - INTERVAL '4 days',
           last_viewed_at = NOW() - INTERVAL '3 days', sent_via_share_intent_at = NOW() - INTERVAL '5 days' WHERE id = $1`,
        [invoice.id, crypto.randomBytes(8).toString('hex')]
      );
    }
    created.push(invoice);
  }
  return created;
}

(async () => {
  await pool.query("DELETE FROM users WHERE email LIKE '%@demo.test'");
  const password_hash = await bcrypt.hash('password123', 10);
  const create = (email) => db.createUser({ email, password_hash, name: 'Maya Chen' });
  const profile = (id, plan) => db.updateUser(id, {
    plan,
    business_name: 'Chen Studio',
    business_email: 'hello@chenstudio.example',
    business_address: '48 Mercer Street\nNew York, NY',
    ...(plan === 'pro' ? { trial_ends_at: new Date(Date.now() + 4.1 * DAY), subscription_status: 'trialing' } : {})
  });

  const pro = await create('pro@demo.test');
  await profile(pro.id, 'pro');
  const invoices = await seedInvoices(pro.id, PRO);
  await db.recordPayment(invoices[1].id, pro.id, { amount: 1000, method: 'bank', paid_on: isoIn(-2), note: 'Deposit' });
  await db.saveRecurring(invoices[4].id, pro.id, { frequency: 'monthly', first_run: isoIn(12), end_date: null, auto_send: true });
  await db.saveRecurring(invoices[0].id, pro.id, { frequency: 'quarterly', first_run: isoIn(30), end_date: isoIn(400), auto_send: false });
  const free = await create('free@demo.test');
  await profile(free.id, 'free');
  await seedInvoices(free.id, FREE);
  const fresh = await create('new@demo.test');
  await db.createSeedInvoice({ user_id: fresh.id });

  console.log('Seeded pro@demo.test, free@demo.test and new@demo.test (password: password123)');
  await pool.end();
})().catch((err) => {
  console.error('Seeding failed:', err.message);
  process.exit(1);
});

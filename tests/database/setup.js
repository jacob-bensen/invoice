'use strict';

/*
 * Runs a test file against real PostgreSQL. Everything happens in a schema
 * created for this process and dropped afterwards, so it is safe to point at
 * a development database.
 */
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');

const base = process.env.DATABASE_URL || 'postgres://app:app@localhost:5432/invoice';
const schema = `test_${process.pid}_${Date.now()}`;
const url = new URL(base);
url.searchParams.set('options', `-c search_path=${schema}`);
process.env.DATABASE_URL = url.toString();
process.env.NODE_ENV = 'test';
for (const key of Object.keys(process.env)) {
  if (/^(RESEND_|STRIPE_)/.test(key)) delete process.env[key];
}

const { db, pool } = require('../../db');

async function admin(sql) {
  const client = new Client({ connectionString: base });
  await client.connect();
  try { await client.query(sql); } finally { await client.end(); }
}

async function start() {
  await admin(`CREATE SCHEMA ${schema}`);
  await pool.query(fs.readFileSync(path.join(__dirname, '../../db/schema.sql'), 'utf8'));
}

async function stop() {
  await pool.end();
  await admin(`DROP SCHEMA ${schema} CASCADE`);
}

let n = 0;
async function makeUser(fields = {}) {
  n += 1;
  const { rows: [user] } = await pool.query(
    "INSERT INTO users (email, password_hash, name) VALUES ($1, 'x', 'Test owner') RETURNING id", [`owner${n}@example.test`]
  );
  return Object.keys(fields).length ? db.updateUser(user.id, fields) : db.getUserById(user.id);
}

async function makeInvoice(user, fields = {}) {
  n += 1;
  const { status = 'sent', due_in = 10, ...rest } = fields;
  const total = rest.total || 100;
  const invoice = await db.createInvoice({
    user_id: user.id,
    invoice_number: `T-${n}`,
    client_name: 'Acme',
    client_email: 'pay@acme.test',
    items: [{ description: 'Work', quantity: 1, unit_price: total }],
    subtotal: total, tax_rate: 0, tax_amount: 0, total,
    issued_date: new Date().toISOString().slice(0, 10),
    due_date: new Date(Date.now() + due_in * 86400000).toISOString().slice(0, 10),
    ...rest
  });
  return status === 'draft' ? invoice : db.updateInvoiceStatus(invoice.id, user.id, status);
}

module.exports = { db, pool, start, stop, makeUser, makeInvoice };

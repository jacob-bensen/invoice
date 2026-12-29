'use strict';

const { nextOccurrence, addDays } = require('../lib/recurrence');

// Dates leave the database as text: see lib/recurrence.js.
const COLUMNS = `r.id, r.user_id, r.source_invoice_id, r.frequency, r.auto_send, r.active,
  r.last_run_at, r.last_invoice_id, r.anchor_date::text, r.next_run::text, r.end_date::text`;

module.exports = (pool) => ({
  async getRecurringByUser(userId) {
    const { rows } = await pool.query(
      `SELECT ${COLUMNS}, i.invoice_number, i.client_name, i.total, i.currency, l.invoice_number AS last_invoice_number
         FROM recurring_invoices r
         JOIN invoices i ON i.id = r.source_invoice_id
         LEFT JOIN invoices l ON l.id = r.last_invoice_id
        WHERE r.user_id = $1 ORDER BY r.active DESC, r.next_run`,
      [userId]
    );
    return rows;
  },

  async getRecurringForInvoice(invoiceId, userId) {
    const { rows } = await pool.query(
      `SELECT ${COLUMNS} FROM recurring_invoices r WHERE r.source_invoice_id = $1 AND r.user_id = $2`,
      [invoiceId, userId]
    );
    return rows[0] || null;
  },

  // One schedule per invoice; saving again replaces it. Returns null when the
  // invoice is not this user's or is the sample.
  async saveRecurring(invoiceId, userId, { frequency, first_run, end_date, auto_send }) {
    const { rows } = await pool.query(
      `INSERT INTO recurring_invoices (user_id, source_invoice_id, frequency, anchor_date, next_run, end_date, auto_send)
       SELECT user_id, id, $3, $4, $4, $5, $6 FROM invoices
        WHERE id = $1 AND user_id = $2 AND NOT COALESCE(is_seed, false)
       ON CONFLICT (source_invoice_id) DO UPDATE SET
         frequency = $3, anchor_date = $4, next_run = $4, end_date = $5, auto_send = $6, active = true
       RETURNING id`,
      [invoiceId, userId, frequency, first_run, end_date || null, auto_send === true]
    );
    return rows[0] || null;
  },

  // Resuming skips the dates that passed while it was paused.
  async setRecurringActive(id, userId, active) {
    const { rows: [r] } = await pool.query(
      `SELECT ${COLUMNS}, CURRENT_DATE::text AS today FROM recurring_invoices r WHERE r.id = $1 AND r.user_id = $2`,
      [id, userId]
    );
    if (!r) return null;
    const next = active && r.next_run < r.today
      ? nextOccurrence(r.anchor_date, r.frequency, addDays(r.today, -1)) : r.next_run;
    if (active && r.end_date && next > r.end_date) return { error: 'ended' };
    await pool.query('UPDATE recurring_invoices SET active = $2, next_run = $3 WHERE id = $1', [id, active, next]);
    return { ...r, active, next_run: next };
  },

  async deleteRecurring(id, userId) {
    const { rows } = await pool.query(
      'DELETE FROM recurring_invoices WHERE id = $1 AND user_id = $2 RETURNING id', [id, userId]
    );
    return rows[0] || null;
  },

  // Only paid plans run; a lapsed plan's schedules wait for it to return.
  async getDueRecurring() {
    const { rows } = await pool.query(
      `SELECT ${COLUMNS} FROM recurring_invoices r JOIN users u ON u.id = r.user_id
        WHERE r.active AND r.next_run <= CURRENT_DATE AND u.plan IN ('pro', 'business', 'agency')
        ORDER BY r.next_run, r.id LIMIT 500`
    );
    return rows;
  },

  // Moves the schedule on before its invoice is made, and only for the caller
  // that still sees the old date, so two servers can never bill a client
  // twice. Returns false when someone else got there first.
  async claimRecurringRun(schedule) {
    const { rows: [{ today }] } = await pool.query('SELECT CURRENT_DATE::text AS today');
    const next = nextOccurrence(schedule.anchor_date, schedule.frequency, today);
    const ended = Boolean(schedule.end_date && next > schedule.end_date);
    const { rowCount } = await pool.query(
      `UPDATE recurring_invoices SET next_run = $3, active = NOT $4::boolean, last_run_at = NOW()
        WHERE id = $1 AND next_run = $2 AND active`,
      [schedule.id, schedule.next_run, next, ended]
    );
    return rowCount === 1;
  },

  // Puts a claimed run back after the invoice could not be made.
  async releaseRecurringRun(schedule) {
    await pool.query('UPDATE recurring_invoices SET next_run = $2, active = true WHERE id = $1', [schedule.id, schedule.next_run]);
  },

  async setRecurringLastInvoice(id, invoiceId) {
    await pool.query('UPDATE recurring_invoices SET last_invoice_id = $2 WHERE id = $1', [id, invoiceId]);
  }
});

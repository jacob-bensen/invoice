'use strict';

const { balanceDue } = require('../lib/balance');

// Queries for payments recorded against invoices. invoices.amount_paid is
// always rewritten from the rows, inside the transaction that changed them.
module.exports = (pool) => {
  async function transaction(work) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  const insert = (client, invoiceId, p) => client.query(
    `INSERT INTO payments (invoice_id, amount, method, paid_on, note, external_id)
     VALUES ($1, $2, $3, COALESCE($4::date, CURRENT_DATE), $5, $6)
     ON CONFLICT (external_id) DO NOTHING RETURNING *`,
    [invoiceId, p.amount, p.method || 'other', p.paid_on || null, p.note || null, p.external_id || null]
  );

  // Reaching the total settles the invoice; dropping below it reopens one.
  const settle = (client, invoiceId, { reopen = false } = {}) => client.query(
    `UPDATE invoices i
        SET amount_paid = s.paid,
            status = CASE WHEN s.paid >= i.total AND i.total > 0 THEN 'paid'
                          WHEN i.status = 'paid' AND $2 THEN 'sent'
                          ELSE i.status END,
            updated_at = NOW()
       FROM (SELECT COALESCE(SUM(amount), 0) AS paid FROM payments WHERE invoice_id = $1) s
      WHERE i.id = $1 RETURNING i.*`,
    [invoiceId, reopen]
  );

  return {
    async getPaymentsForInvoice(invoiceId) {
      const { rows } = await pool.query(
        'SELECT * FROM payments WHERE invoice_id = $1 ORDER BY paid_on, id', [invoiceId]
      );
      return rows;
    },

    async getPaymentsByUser(userId) {
      const { rows } = await pool.query(
        `SELECT p.* FROM payments p JOIN invoices i ON i.id = p.invoice_id
          WHERE i.user_id = $1 ORDER BY p.paid_on, p.id`, [userId]
      );
      return rows;
    },

    // Records a payment the owner entered. Returns { invoice, payment }, or
    // { error } with 'not_found', 'not_open' (draft, sample or already paid)
    // or 'too_much'.
    recordPayment(invoiceId, userId, payment) {
      return transaction(async (client) => {
        const { rows: [invoice] } = await client.query(
          'SELECT * FROM invoices WHERE id = $1 AND user_id = $2 FOR UPDATE', [invoiceId, userId]
        );
        if (!invoice) return { error: 'not_found' };
        if (invoice.is_seed || !['sent', 'overdue'].includes(invoice.status)) return { error: 'not_open' };
        if (payment.amount > balanceDue(invoice)) return { error: 'too_much', balance: balanceDue(invoice) };
        const { rows: [row] } = await insert(client, invoice.id, payment);
        const { rows: [updated] } = await settle(client, invoice.id);
        return { invoice: updated, payment: row };
      });
    },

    // Card payments cannot be removed: the money did move.
    deletePayment(paymentId, invoiceId, userId) {
      return transaction(async (client) => {
        const { rows: [invoice] } = await client.query(
          'SELECT id FROM invoices WHERE id = $1 AND user_id = $2 FOR UPDATE', [invoiceId, userId]
        );
        if (!invoice) return null;
        const { rows: [gone] } = await client.query(
          'DELETE FROM payments WHERE id = $1 AND invoice_id = $2 AND external_id IS NULL RETURNING id',
          [paymentId, invoice.id]
        );
        if (!gone) return null;
        const { rows: [updated] } = await settle(client, invoice.id, { reopen: true });
        return updated;
      });
    },

    // Records what a client paid through a Stripe link. Found by link id, or
    // by the invoice id Stripe carries in the metadata when the link has been
    // replaced since the client opened it. Returns the updated invoice with
    // `was_paid`, or null for an unknown link or a repeated delivery.
    markInvoicePaidByPaymentLinkId(linkId, { invoiceId, amount, sessionId } = {}) {
      return transaction(async (client) => {
        const { rows: [invoice] } = await client.query(
          `SELECT * FROM invoices WHERE payment_link_id = $1 OR id = $2
            ORDER BY (payment_link_id = $1) DESC NULLS LAST LIMIT 1 FOR UPDATE`,
          [linkId, Number.isInteger(invoiceId) ? invoiceId : null]
        );
        if (!invoice) return null;
        const paid = Number(amount) > 0 ? Number(amount) : balanceDue(invoice);
        if (!(paid > 0)) return null;
        const { rows: [row] } = await insert(client, invoice.id, {
          amount: paid, method: 'stripe', external_id: sessionId || linkId
        });
        if (!row) return null;
        const { rows: [updated] } = await settle(client, invoice.id);
        return { ...updated, was_paid: invoice.status === 'paid' };
      });
    }
  };
};

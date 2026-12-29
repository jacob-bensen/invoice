'use strict';

// Clients are created and linked by the link_invoice_client trigger (see
// db/schema.sql); these queries read and correct them.
module.exports = (pool) => ({
  // Clients with at least one invoice, most recently invoiced first.
  async getClientsByUser(userId) {
    const { rows } = await pool.query(
      `SELECT c.* FROM clients c
         JOIN (SELECT client_id, MAX(created_at) AS last FROM invoices
                WHERE user_id = $1 AND client_id IS NOT NULL GROUP BY client_id) i ON i.client_id = c.id
        WHERE c.user_id = $1 ORDER BY i.last DESC`,
      [userId]
    );
    return rows;
  },

  async getClientById(id, userId) {
    const { rows } = await pool.query('SELECT * FROM clients WHERE id = $1 AND user_id = $2', [id, userId]);
    return rows[0] || null;
  },

  // Saves a client and carries the new details onto their unpaid invoices.
  // Paid invoices are a record of what was sent, so they stay as they were.
  // Returns null when the client is not this user's, and { error: 'taken' }
  // when another client already has that email address (or name).
  async updateClient(id, userId, { name, email, phone, address, notes }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [updated] } = await client.query(
        `UPDATE clients SET name = $3, email = $4, phone = $5, address = $6, notes = $7, updated_at = NOW()
          WHERE id = $1 AND user_id = $2 RETURNING *`,
        [id, userId, name, email || null, phone || null, address || null, notes || null]
      );
      if (updated) {
        await client.query(
          `UPDATE invoices SET client_name = $3, client_email = $4, client_phone = $5, client_address = $6, updated_at = NOW()
            WHERE client_id = $1 AND user_id = $2 AND status <> 'paid'`,
          [id, userId, name, email || null, phone || null, address || null]
        );
        // The trigger keeps an old phone or address when an invoice has
        // none, so write the cleared values last.
        await client.query('UPDATE clients SET phone = $2, address = $3 WHERE id = $1', [id, phone || null, address || null]);
      }
      await client.query('COMMIT');
      return updated || null;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if (err.code === '23505') return { error: 'taken' };
      throw err;
    } finally {
      client.release();
    }
  }
});

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { displayStatus, invoiceTotals, monthlyRevenue, summarizeClients, niceMax } = require('../lib/invoice-stats');
const { toCsv, csvCell } = require('../lib/csv');

const now = new Date(2026, 5, 15, 12);
const inv = (over) => ({ status: 'sent', total: '100.00', client_name: 'Acme', is_seed: false, ...over });

test('a sent invoice turns overdue the day after its due date', () => {
  assert.equal(displayStatus(inv({ due_date: new Date(2026, 5, 15) }), now), 'sent');
  assert.equal(displayStatus(inv({ due_date: new Date(2026, 5, 14) }), now), 'overdue');
  assert.equal(displayStatus(inv({ due_date: null }), now), 'sent');
});

test('paid and draft invoices are never overdue', () => {
  const due_date = new Date(2020, 0, 1);
  assert.equal(displayStatus(inv({ status: 'paid', due_date }), now), 'paid');
  assert.equal(displayStatus(inv({ status: 'draft', due_date }), now), 'draft');
});

test('totals leave out drafts and the sample invoice', () => {
  assert.deepEqual(
    invoiceTotals([inv(), inv({ status: 'paid', total: '50' }), inv({ status: 'overdue', total: '25' }),
      inv({ status: 'draft', total: '999' }), inv({ is_seed: true, total: '999' })]),
    { invoiced: 175, collected: 50, outstanding: 125 }
  );
});

test('monthly revenue buckets by paid date, oldest month first', () => {
  const chart = monthlyRevenue([
    inv({ status: 'paid', total: '300', paid_at: new Date(2026, 5, 1) }),
    inv({ status: 'paid', total: '200', paid_at: new Date(2026, 5, 9) }),
    inv({ status: 'paid', total: '80', paid_at: new Date(2025, 6, 3) }),
    inv({ status: 'paid', total: '9999', paid_at: new Date(2025, 5, 30) }), // 13th month back
    inv({ total: '9999' })
  ], { now });
  assert.equal(chart.months.length, 12);
  assert.deepEqual([chart.months[0].label, chart.months[0].total], ['Jul', 80]);
  assert.deepEqual([chart.months[11].label, chart.months[11].total, chart.months[11].count], ['Jun', 500, 2]);
  assert.equal(chart.total, 580);
  assert.equal(chart.max, 500);
});

test('monthly revenue is null when nothing was collected', () => {
  assert.equal(monthlyRevenue([inv(), inv({ status: 'draft' })], { now }), null);
});

test('axis maximum rounds up to a readable number', () => {
  assert.deepEqual([1, 11, 420, 5001, 8100].map(niceMax), [1, 20, 500, 8000, 10000]);
});

test('clients are grouped by email, then name, ignoring case', () => {
  const clients = summarizeClients([
    inv({ id: 3, client_name: 'Acme Inc', client_email: 'Pay@Acme.test', due_date: new Date(2026, 0, 1) }),
    inv({ id: 2, client_name: 'Acme', client_email: 'pay@acme.test', status: 'paid', total: '40' }),
    inv({ id: 1, client_name: 'Bolt', status: 'draft' }),
    inv({ id: 0, client_name: 'Sample', is_seed: true })
  ], { now });
  assert.equal(clients.length, 2);
  assert.deepEqual(
    [clients[0].name, clients[0].invoiceCount, clients[0].invoiced, clients[0].outstanding, clients[0].overdue],
    ['Acme Inc', 2, 140, 100, true]
  );
  assert.deepEqual([clients[1].name, clients[1].invoiceCount, clients[1].invoiced], ['Bolt', 1, 0]);
});

test('CSV quotes separators and defuses formulas but keeps numbers numeric', () => {
  assert.equal(csvCell('Smith, "Jo"'), '"Smith, ""Jo"""');
  assert.equal(csvCell('=HYPERLINK("http://x")'), '"\'=HYPERLINK(""http://x"")"');
  assert.equal(csvCell(-12.5), '-12.5');
  assert.equal(csvCell(null), '');
  assert.equal(toCsv(['a', 'b'], [[1, 'x']]), 'a,b\r\n1,x\r\n');
});

'use strict';

// Date arithmetic for recurring invoices. Dates are 'YYYY-MM-DD' strings
// throughout, so no time zone can move them.

const FREQUENCIES = Object.freeze({
  weekly: { label: 'Every week', days: 7 },
  biweekly: { label: 'Every 2 weeks', days: 14 },
  monthly: { label: 'Every month', months: 1 },
  quarterly: { label: 'Every 3 months', months: 3 },
  yearly: { label: 'Every year', months: 12 }
});

const iso = (date) => date.toISOString().slice(0, 10);

function isIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && iso(date) === value;
}

function addDays(value, days) {
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return iso(date);
}

// The nth occurrence after `anchor`. Counting from the anchor each time keeps
// "the 31st" from drifting to the 28th after February.
function occurrence(anchor, frequency, n) {
  const step = FREQUENCIES[frequency];
  if (step.days) return addDays(anchor, step.days * n);
  const [year, month, day] = anchor.split('-').map(Number);
  const first = new Date(Date.UTC(year, month - 1 + step.months * n, 1));
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(day, lastDay));
  return iso(first);
}

// First occurrence later than `after`. Runs that were missed (the plan
// lapsed, the server was down) are skipped rather than sent all at once.
function nextOccurrence(anchor, frequency, after) {
  let n = 0;
  while (occurrence(anchor, frequency, n) <= after) n += 1;
  return occurrence(anchor, frequency, n);
}

module.exports = { FREQUENCIES, isIsoDate, addDays, occurrence, nextOccurrence };

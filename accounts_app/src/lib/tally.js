// lib/tally.js — Expense / Payment ↔ Journal "Tally" check
//
// JournalHealth.jsx already checks whether a journal entry EXISTS for a
// given expense/payment (by source/source_id). This is a step further: it
// checks whether the journal entry that exists actually agrees with the
// record — same date, same amount. A journal entry can exist but drift
// from the source row if the expense/payment was edited after posting, or
// the journal entry was hand-edited. That drift is invisible to Journal
// Health but is exactly the kind of thing that causes a GST filing or a
// payment to quietly go missing from reports.
//
// Used by the "🔎 Tally" button on the Expenses and Payments pages.

import { CATEGORY_ACCOUNT_MAP } from './db.js';

const AMT_TOL = 0.5; // paise/rounding tolerance
const AUTO_IMPORT_NOTE = 'Auto-imported from bank statement';

// Lookups built once per loaded set of entries / lines (and reused until the data changes), so
// checking thousands of expenses doesn't scan every journal line for each one.
const IDX = new WeakMap();   // journalLines -> WeakMap(journalEntries -> index)
function indexOf(journalEntries, journalLines) {
  let inner = IDX.get(journalLines);
  if (!inner) { inner = new WeakMap(); IDX.set(journalLines, inner); }
  let ix = inner.get(journalEntries);
  if (ix) return ix;
  const debit = new Map(), debitAccts = new Map(), bySource = new Map(), byDate = new Map();
  for (const l of journalLines) {
    if (l.type !== 'debit') continue;
    debit.set(l.journal_id, (debit.get(l.journal_id) || 0) + Number(l.amount));
    (debitAccts.get(l.journal_id) || debitAccts.set(l.journal_id, []).get(l.journal_id)).push(l.account_id);
  }
  for (const j of journalEntries) {
    const k = `${j.source}:${j.source_id}`;
    if (!bySource.has(k)) bySource.set(k, j);
    (byDate.get(j.entry_date) || byDate.set(j.entry_date, []).get(j.entry_date)).push(j);
  }
  ix = { debit, debitAccts, bySource, byDate };
  inner.set(journalEntries, ix);
  return ix;
}
const LINES_IDX = new WeakMap();   // journalLines -> Map(journal_id -> debit total), for one-off jeAmount calls
function debitTotals(journalLines) {
  let m = LINES_IDX.get(journalLines);
  if (m) return m;
  m = new Map();
  for (const l of journalLines) if (l.type === 'debit') m.set(l.journal_id, (m.get(l.journal_id) || 0) + Number(l.amount));
  LINES_IDX.set(journalLines, m);
  return m;
}

// A journal entry is always balanced (debit total === credit total), so
// summing either side gives the entry's amount.
export function jeAmount(je, journalLines) {
  return debitTotals(journalLines).get(je.id) || 0;
}

function compare(recordDate, recordAmount, je, journalLines, via) {
  const jeAmt = jeAmount(je, journalLines);
  const dateOk = je.entry_date === recordDate;
  const amtOk = Math.abs(jeAmt - Number(recordAmount)) <= AMT_TOL;

  if (dateOk && amtOk) return { status: 'matched', journal: je, via };

  const parts = [];
  if (!dateOk) parts.push(`journal dated ${je.entry_date}, record dated ${recordDate}`);
  if (!amtOk) parts.push(`journal amount ₹${jeAmt.toFixed(2)}, record amount ₹${Number(recordAmount).toFixed(2)}`);
  return { status: 'mismatch', reason: parts.join(' · '), journal: je, via };
}

const ACCT_NAMES = new WeakMap();   // accounts -> Map(id -> lower-case name)
function acctNames(accounts) {
  let m = ACCT_NAMES.get(accounts);
  if (!m) { m = new Map(accounts.map(a => [a.id, String(a.name || '').toLowerCase()])); ACCT_NAMES.set(accounts, m); }
  return m;
}

export function tallyExpense(expense, journalEntries, journalLines, accounts = []) {
  const ix = indexOf(journalEntries, journalLines);
  const je = ix.bySource.get(`expense:${expense.id}`);
  if (je) return compare(expense.expense_date, expense.amount, je, journalLines, 'expense');

  // No journal entry formally linked to this expense (source_id match).
  // That doesn't necessarily mean nothing was posted for it — it's common
  // for someone to enter the same real transaction as a manual Journal
  // Voucher instead of through the expense's own auto-post, especially for
  // expenses added before Tally existed. Same date, same amount, and a
  // debit line on the account this expense's category would normally post
  // to is a strong enough match to not call it "missing".
  const acctKey = (CATEGORY_ACCOUNT_MAP[expense.category] || 'Miscellaneous').toLowerCase();
  const names = acctNames(accounts);
  const candidate = (ix.byDate.get(expense.expense_date) || []).find(j => {
    if (Math.abs((ix.debit.get(j.id) || 0) - Number(expense.amount)) > AMT_TOL) return false;
    return (ix.debitAccts.get(j.id) || []).some(id => (names.get(id) || '').includes(acctKey));
  });
  if (candidate) return { status: 'matched', journal: candidate, via: 'manual_journal' };

  return { status: 'missing', reason: 'No journal entry found for this expense' };
}

export function tallyPayment(payment, journalEntries, journalLines) {
  const ix = indexOf(journalEntries, journalLines);
  const je = ix.bySource.get(`payment:${payment.id}`);
  if (je) return compare(payment.payment_date, payment.amount, je, journalLines, 'payment');

  // Bank-imported payments deliberately never get their own journal entry
  // (see BankImport.jsx / saveBankTxnWithJournal) — the money was already
  // posted via the bank transaction's own entry, source='bank_import'.
  // Fall back to matching by date + amount against those so these don't
  // show up as false "missing" every time.
  if (payment.notes === AUTO_IMPORT_NOTE) {
    const candidate = (ix.byDate.get(payment.payment_date) || []).find(j =>
      j.source === 'bank_import' &&
      Math.abs((ix.debit.get(j.id) || 0) - Number(payment.amount)) <= AMT_TOL
    );
    if (candidate) return { status: 'matched', journal: candidate, via: 'bank_import' };
    return { status: 'missing', reason: 'Auto-imported payment — no matching bank-import journal entry found' };
  }

  return { status: 'missing', reason: 'No journal entry found for this payment' };
}

export function tallySummary(resultsById) {
  const results = Object.values(resultsById);
  return {
    matched: results.filter(r => r.status === 'matched').length,
    mismatch: results.filter(r => r.status === 'mismatch').length,
    missing: results.filter(r => r.status === 'missing').length,
    total: results.length,
  };
}

// ── Duplicate detection ─────────────────────────────────────────────────────
//
// Different problem from the tally checks above: those confirm an
// *already-saved* record still matches its journal entry. This instead runs
// BEFORE saving, to catch a second expense/journal entry that's really the
// same transaction entered twice. Used by ExpenseModal and JournalModal.

// Journal: an entry on the same date, for the same business, is flagged as a
// likely duplicate of the one being saved if EITHER its description matches
// OR its total amount matches. Either signal alone is enough to warn on —
// a duplicate is often re-typed with a slightly different description but
// the same numbers, or copy-pasted (same description) and then the amount
// gets edited. Requiring both at once (the old check effectively required
// description alone) misses too many real duplicates.
export function findDuplicateJournalEntry(candidate, allEntries, journalLines, excludeId) {
  const candDesc = (candidate.description || '').trim().toLowerCase();
  const candAmt = Number(candidate.totalAmount) || 0;
  return allEntries.find(e => {
    if (excludeId && e.id === excludeId) return false;
    if (e.business_id !== candidate.business_id) return false;
    if (e.entry_date !== candidate.entry_date) return false;
    const sameDesc = !!candDesc && (e.description || '').trim().toLowerCase() === candDesc;
    const sameAmt = candAmt > 0 && Math.abs(jeAmount(e, journalLines) - candAmt) <= AMT_TOL;
    return sameDesc || sameAmt;
  }) || null;
}

// Expenses: same business, same date, same category, same vendor (or both
// blank), same amount. That combination essentially never happens twice on
// purpose, so it's a strong enough signal to flag on its own without
// needing to also match the free-text description.
export function findDuplicateExpense(candidate, allExpenses, excludeId) {
  const candAmt = Number(candidate.amount) || 0;
  return allExpenses.find(e => {
    if (excludeId && e.id === excludeId) return false;
    if (e.business_id !== candidate.business_id) return false;
    if (e.expense_date !== candidate.expense_date) return false;
    if ((e.category || '') !== (candidate.category || '')) return false;
    if ((e.vendor_id || null) !== (candidate.vendor_id || null)) return false;
    return Math.abs(Number(e.amount) - candAmt) <= AMT_TOL;
  }) || null;
}

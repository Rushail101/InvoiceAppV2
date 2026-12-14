// bankMatch.js — every rupee that moves through the bank must be booked exactly once.
//
// A bank statement row is the same money as a payment / expense / manual JV you already
// entered when: same business, the entry moves a bank ledger the same way (bank credit =
// money in = Dr Bank; bank debit = money out = Cr Bank), same amount, within MATCH_DAYS.
// Then the bank row is LINKED to that entry (bank_transactions.matched_journal_id) instead
// of getting a second "bank import" journal entry.
//
// The same rule runs in the database (sql/migrations/006_bank_no_double.sql) for imports and
// new entries; this file finds doubles that are already in the books, for Journal Health.

export const MATCH_DAYS = 3;
const DAY = 86400000;
const NOT_BANK = /charge|fee|interest|loan|overdraft|\bod\b|commission|suspense|clearing/i;

// Bank ledgers in the Chart of Accounts: "Bank Account", "ICICI Bank", "HDFC Bank A/c"…
// but never expense/income accounts like "Bank Charges" or "Bank Interest".
export function bankLedgerIds(accounts = [], bizId = null) {
  const mine = accounts.filter(a => !bizId || a.business_id === bizId);
  const ids = mine.filter(a => /bank/i.test(a.name) && !NOT_BANK.test(a.name)
    && (!a.group || a.group === 'asset' || /bank account/i.test(a.name))).map(a => a.id);
  return new Set(ids);
}

const days = (a, b) => Math.abs(new Date(a) - new Date(b)) / DAY;

// Signed movement of the bank ledgers in one entry: + money in (Dr Bank), − money out (Cr Bank).
export function bankMove(lines, bankIds) {
  let s = 0;
  for (const l of lines) if (bankIds.has(l.account_id)) s += (l.type === 'debit' ? 1 : -1) * Number(l.amount || 0);
  return Math.round(s * 100) / 100;
}

// Entries that are (or have been) reversed, and the reversals themselves, never take part:
// pairing a duplicate with an entry the user already reversed would wipe the money out.
function reversedIds(journalEntries) {
  const s = new Set();
  for (const e of journalEntries) if (e.source === 'reversal') { s.add(e.id); if (e.source_id) s.add(e.source_id); }
  return s;
}

function otherAccountNames(lines, bankIds, accounts) {
  return lines.filter(l => !bankIds.has(l.account_id)).map(l => accounts.find(a => a.id === l.account_id)?.name).filter(Boolean);
}

// Best candidate for one bank movement: closest date, then the one booked to the same
// other account (e.g. both "GST Payable"), then the oldest.
function pick(cands, date, wantNames) {
  return cands.slice().sort((x, y) =>
    days(x.entry_date, date) - days(y.entry_date, date)
    || (wantNames.some(n => y.names.includes(n)) - wantNames.some(n => x.names.includes(n)))
    || String(x.created_at || x.entry_date).localeCompare(String(y.created_at || y.entry_date)))[0];
}

function groupLines(journalLines) {
  const by = {};
  for (const l of journalLines) (by[l.journal_id] ||= []).push(l);
  return by;
}

// For Journal Health: money already booked twice.
//   twice:  a bank-import entry + your own entry for the same bank movement
//           → fix = delete the bank-import entry and link the bank row to your entry
//   review: two of your own entries (JV / expense / payment) for the same bank movement on
//           the same day — could be a real double or two genuine payments; you decide.
// Key for a pair of entries, the same whichever order they come in (used for "not a double").
export const pairKey = (a, b) => [a, b].sort().join('|');

export function findBookedTwice({ journalEntries, journalLines, accounts, bankTransactions = [], bankLinks = [], bizId = null, reviewed = new Set() }) {
  const linesBy = groupLines(journalLines);
  const rev = reversedIds(journalEntries);
  // entries already tied to a bank row: linked to one, or a payment linked in Bank Receipts
  const linkedPayments = new Set(bankLinks.map(l => l.payment_id));
  const claimed = new Set(bankTransactions.map(t => t.matched_journal_id).filter(Boolean));
  for (const e of journalEntries) if (e.source === 'payment' && linkedPayments.has(e.source_id)) claimed.add(e.id);
  const txnById = Object.fromEntries(bankTransactions.map(t => [t.id, t]));
  const out = { twice: [], review: [] };
  const bizIds = bizId ? [bizId] : [...new Set(journalEntries.map(e => e.business_id))];
  for (const biz of bizIds) {
    const bankIds = bankLedgerIds(accounts, biz);
    if (!bankIds.size) continue;
    const rows = journalEntries.filter(e => e.business_id === biz && !rev.has(e.id))
      .map(e => ({ ...e, move: bankMove(linesBy[e.id] || [], bankIds), names: otherAccountNames(linesBy[e.id] || [], bankIds, accounts) }))
      .filter(e => e.move !== 0);
    const imports = rows.filter(e => e.source === 'bank_import').sort((a, b) => String(a.entry_date).localeCompare(String(b.entry_date)));
    const own = rows.filter(e => e.source !== 'bank_import' && !claimed.has(e.id));
    const used = new Set();
    const ownByAmt = new Map();   // amount in paise -> entries, so each import only looks at same-amount entries
    for (const e of own) { const k = Math.round(e.move * 100); (ownByAmt.get(k) || ownByAmt.set(k, []).get(k)).push(e); }
    for (const bi of imports) {
      const k = Math.round(bi.move * 100);
      const near = [...(ownByAmt.get(k - 1) || []), ...(ownByAmt.get(k) || []), ...(ownByAmt.get(k + 1) || [])];
      const cands = near.filter(e => !used.has(e.id) && Math.abs(e.move - bi.move) < 0.01 && days(e.entry_date, bi.entry_date) <= MATCH_DAYS);
      if (!cands.length) continue;
      const m = pick(cands, bi.entry_date, bi.names);
      used.add(m.id);
      out.twice.push({ bankEntry: bi, entry: m, txn: txnById[bi.source_id] || null, amount: Math.abs(bi.move), daysApart: Math.round(days(m.entry_date, bi.entry_date)) });
    }
    // your own entries that look like the same payment typed twice (same day, same amount, same direction)
    const seen = new Set();
    const ownAll = rows.filter(e => e.source !== 'bank_import');
    const buckets = new Map();   // same day + same amount (to the paisa) + same direction
    for (const e of ownAll) { const k = `${e.entry_date}|${Math.round(e.move * 100)}`; (buckets.get(k) || buckets.set(k, []).get(k)).push(e); }
    for (const list of buckets.values()) for (const a of list) for (const b of list) {
      if (a.id >= b.id || Math.abs(a.move - b.move) >= 0.01) continue;
      const k = [a.id, b.id].join('|');
      if (seen.has(k) || reviewed.has(pairKey(a.id, b.id))) continue;
      seen.add(k);
      out.review.push({ a, b, amount: Math.abs(a.move) });
    }
  }
  out.twice.sort((x, y) => String(y.bankEntry.entry_date).localeCompare(String(x.bankEntry.entry_date)));
  out.review.sort((x, y) => String(y.a.entry_date).localeCompare(String(x.a.entry_date)));
  return out;
}

// Evidence for one "entered twice?" pair, so you can decide without digging:
// how many rows the bank statement has for that money, and whether the two
// records carry the same or different references (UTR).
//   bankRows: this business's bank transactions; refA/refB: the records' own references
export function doubleHint({ date, move, bankRows, refA, refB, linkedA, linkedB }) {
  const dir = move > 0 ? 'credit' : 'debit';
  const amt = Math.abs(move);
  const near = bankRows.filter(t => days(t.txn_date, date) <= 3);
  const same = near.filter(t => t.type === dir && Math.abs(Number(t.amount) - amt) < 0.01 && days(t.txn_date, date) <= 1);
  const norm = r => String(r || '').replace(/\s+/g, '').toUpperCase();
  const ra = norm(refA), rb = norm(refB);
  if (ra && rb && ra === rb) return { verdict: 'double', text: 'Same reference on both: almost certainly entered twice', bank: same.length };
  if (linkedA && linkedB) return { verdict: 'real', text: 'Each is linked to its own bank row: both real', bank: same.length };
  if (same.length >= 2) return { verdict: 'real', text: `Bank statement has ${same.length} of these: probably both real`, bank: same.length };
  if (same.length === 1) return { verdict: 'double', text: 'Bank statement has only 1 of these: probably entered twice', bank: 1 };
  if (ra && rb) return { verdict: 'unsure', text: 'Different references: probably two payments (not in the bank statement)', bank: 0 };
  return { verdict: 'unsure', text: near.length ? 'Not in the bank statement: check your records' : 'No bank statement imported for these dates', bank: 0 };
}

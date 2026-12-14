import { bankLedgerIds } from './bankMatch.js';
// manualCleanup.js — plan for removing manual journal vouchers in bulk.
//
// A manual JV has no stored link to an invoice or bill, so "linked" is worked out from clues.
// A manual JV is KEPT when:
//   • it mentions an invoice / proforma / purchase-bill / PO number (reference, description,
//     narration or a line's narration), e.g. "26-27/1051", "SF/2026/778", "Inv 1051"
//   • it uses a customer or supplier account (Accounts Receivable / Payable, debtors / creditors)
//   • it is an opening balance or a capital / equity entry (safety; you can still tick it)
// With expensesOnly (the default) income, sales and money-received JVs are kept too, so only
// expenses and money paid out are planned for deletion.
// Everything else is planned for deletion; you can untick any of them.
// Reversals of a deleted JV are deleted with it, so they don't leave a one-sided entry behind.
// Bank rows booked through a deleted JV are re-booked from the bank import afterwards.

const PARTY_ACCT = /accounts?\s*receivable|accounts?\s*payable|sundry\s*debtors?|sundry\s*creditors?|\bdebtors?\b|\bcreditors?\b|trade\s*(receivables?|payables?)/i;
const EQUITY_ACCT = /opening|capital|equity|retained|reserves?/i;
const OPENING_TEXT = /opening\s*bal|\bopening\b|capital\s*(introduced|contribution|infused)/i;

export const isManual = e => !e.source || e.source === 'manual';

// Which way a JV moves money:
//   'in'  — money received or income/sales booked (Dr Bank/Cash, or Cr an income account)
//   'out' — an expense or money paid out (Dr an expense account, or Cr Bank/Cash)
//   'other' — neither (transfers, adjustments)
const CASH_ACCT = /\bcash\b|petty/i;
function moneyKind(lines, acct, bankIds) {
  let incomeCr = false, expenseDr = false, moneyDr = false, moneyCr = false;
  for (const l of lines) {
    const a = acct[l.account_id];
    if (!a) continue;
    const money = bankIds.has(a.id) || (CASH_ACCT.test(a.name) && (!a.group || a.group === 'asset'));
    if (l.type === 'credit' && a.group === 'income') incomeCr = true;
    if (l.type === 'debit' && a.group === 'expense') expenseDr = true;
    if (l.type === 'debit' && money) moneyDr = true;
    if (l.type === 'credit' && money) moneyCr = true;
  }
  if (incomeCr) return 'in';                    // sales / other income
  if (expenseDr) return 'out';                  // an expense
  if (moneyDr && moneyCr) return 'other';       // bank ↔ cash transfer
  if (moneyDr) return 'in';                     // money received (refund, loan in…)
  if (moneyCr) return 'out';                    // money paid out (GST, advance…)
  return 'other';
}

// "26-27/1051" → ["26-27/1051", tail "1051"];  "PI/26-27/1001" → [..., "1001"]
function invoiceTokens(invoices) {
  const full = new Map();   // lower-cased number → label
  const tails = new Map();  // numeric tail (≥3 digits) → label, only when unambiguous
  const tailCount = {};
  for (const inv of invoices) {
    for (const n of [inv.invoice_number, inv.proforma_number, inv.po_number]) {
      const s = String(n || '').trim();
      if (s.length < 4) continue;
      const label = `${inv.type === 'purchase' ? 'Bill' : inv.status === 'proforma' ? 'Proforma' : 'Invoice'} ${s}`;
      full.set(s.toLowerCase(), label);
      const t = s.match(/(\d{3,})\s*$/)?.[1];
      if (t) { tailCount[t] = (tailCount[t] || 0) + 1; tails.set(t, label); }
    }
  }
  for (const [t, c] of Object.entries(tailCount)) if (c > 1) tails.delete(t);   // "1001" used twice → not a clue
  return { full, tails };
}

function mentionedInvoice(text, tok) {
  const low = text.toLowerCase();
  for (const [num, label] of tok.full) if (low.includes(num)) return label;
  // "Inv 1051", "invoice no. 1051", "bill #778", "PI 1003"
  const re = /\b(?:inv(?:oice)?|bill|pi|proforma|po)\b\s*(?:no\.?|number|#|:)?\s*(\d{3,})\b/gi;
  let m;
  while ((m = re.exec(text))) if (tok.tails.has(m[1])) return tok.tails.get(m[1]);
  return null;
}

export function planManualCleanup({ journalEntries, journalLines, accounts, invoices = [], bankTransactions = [], bizId = null, expensesOnly = true }) {
  const bankIds = bankLedgerIds(accounts, bizId);
  const inBiz = e => !bizId || e.business_id === bizId;
  const acct = Object.fromEntries(accounts.map(a => [a.id, a]));
  const linesBy = {};
  for (const l of journalLines) (linesBy[l.journal_id] ||= []).push(l);
  const reversalsOf = {};
  for (const e of journalEntries) if (e.source === 'reversal' && e.source_id) (reversalsOf[e.source_id] ||= []).push(e);
  const bankRowsBy = {};
  for (const t of bankTransactions) if (t.matched_journal_id) (bankRowsBy[t.matched_journal_id] ||= []).push(t);
  const tok = invoiceTokens(invoices.filter(inBiz));

  return journalEntries.filter(e => inBiz(e) && isManual(e)).map(e => {
    const lines = linesBy[e.id] || [];
    const names = [...new Set(lines.map(l => acct[l.account_id]?.name).filter(Boolean))];
    const amount = lines.filter(l => l.type === 'debit').reduce((s, l) => s + Number(l.amount || 0), 0);
    const text = [e.reference, e.description, e.narration, ...lines.map(l => l.narration)].filter(Boolean).join(' · ');
    let keep = null;
    const inv = mentionedInvoice(text, tok);
    if (inv) keep = `Mentions ${inv}`;
    else if (names.some(n => PARTY_ACCT.test(n))) keep = `Uses ${names.find(n => PARTY_ACCT.test(n))}`;
    else if (OPENING_TEXT.test(text) || names.some(n => EQUITY_ACCT.test(n))) keep = 'Opening balance / capital entry';
    const kind = moneyKind(lines, acct, bankIds);
    if (!keep && expensesOnly && kind === 'in') keep = 'Income / money received';
    if (!keep && expensesOnly && kind === 'other') keep = 'Not an expense (transfer / adjustment)';
    return { entry: e, lines, names, kind, amount: Math.round(amount * 100) / 100, keep,
      reversals: reversalsOf[e.id] || [], bankRows: bankRowsBy[e.id] || [] };
  }).sort((a, b) => String(b.entry.entry_date).localeCompare(String(a.entry.entry_date)));
}

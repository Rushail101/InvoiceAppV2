// billLinkCheck.js — bank rows linked to a purchase bill whose own Bank-page entry still sends the money
// to an expense (e.g. booked with "Book without a bill" as Dr Raw Materials, then linked to the bill).
// The bill already booked the cost (Dr Raw Materials / Cr Accounts Payable), so that entry should
// debit Accounts Payable instead; otherwise the cost is counted twice and the bill stays owed in the books.
// Payments with their own payment entry (Dr Accounts Payable / Cr Bank) are fine and not listed.

export function findBillLinksOffPayable({ bankLinks = [], payments = [], invoices = [], journalEntries = [], journalLines = [], accounts = [], bizId = null }) {
  const bills = new Map(invoices.filter(i => i.type === 'purchase' && (!bizId || i.business_id === bizId)).map(i => [i.id, i]));
  const payById = new Map(payments.map(p => [p.id, p]));
  const ownPaymentEntry = new Set(journalEntries.filter(e => e.source === 'payment').map(e => e.source_id));
  const bankEntry = new Map(journalEntries.filter(e => e.source === 'bank_import').map(e => [e.source_id, e]));
  const linesBy = new Map();
  for (const l of journalLines) (linesBy.get(l.journal_id) || linesBy.set(l.journal_id, []).get(l.journal_id)).push(l);
  const apIds = new Set(accounts.filter(a => /accounts\s*payable/i.test(a.name)).map(a => a.id));
  const name = new Map(accounts.map(a => [a.id, a.name]));

  const perTxn = new Map();   // bank row -> { linked, bills: Set }
  for (const l of bankLinks) {
    const p = payById.get(l.payment_id);
    const bill = p && bills.get(p.invoice_id);
    if (!bill || ownPaymentEntry.has(p.id)) continue;
    const e = perTxn.get(l.bank_txn_id) || perTxn.set(l.bank_txn_id, { linked: 0, bills: new Set() }).get(l.bank_txn_id);
    e.linked += Number(l.amount || 0);
    e.bills.add(bill.invoice_number || 'bill');
  }
  const out = [];
  for (const [txnId, x] of perTxn) {
    const entry = bankEntry.get(txnId);
    if (!entry) continue;                 // matched to one of your own entries: not judged here
    const lines = linesBy.get(entry.id) || [];
    const apDebit = lines.filter(l => l.type === 'debit' && apIds.has(l.account_id)).reduce((s, l) => s + Number(l.amount || 0), 0);
    const short = Math.round((x.linked - apDebit) * 100) / 100;
    if (short <= 0.5) continue;
    const from = lines.filter(l => l.type === 'debit' && !apIds.has(l.account_id)).sort((a, b) => Number(b.amount) - Number(a.amount))[0];
    if (!from) continue;
    out.push({ txnId, entry, amount: Math.min(short, Number(from.amount)), fromAccount: name.get(from.account_id) || 'an expense account', bills: [...x.bills] });
  }
  return out.sort((a, b) => String(b.entry.entry_date).localeCompare(String(a.entry.entry_date)));
}

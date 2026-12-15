// partners.js — the money side of partners: balances, and each month's salary / interest / TDS.
//
// Accounts per partner:  Capital A/c – Name (equity), Drawings – Name (equity), a loan account (liability).
// Shared accounts:       Partners' Remuneration and Interest to Partners (expenses), TDS Payable (liability).
//
// Each month (one journal entry per partner, source 'partner_month'):
//   Dr Partners' Remuneration   salary
//   Dr Interest to Partners     interest on capital + interest on loan
//     Cr Capital A/c – Name     salary + interest on capital − TDS
//     Cr Loan – Name            interest on loan
//     Cr TDS Payable            TDS
// TDS (Income-tax Act sec. 194T, from 1 Apr 2025): 10% once the partner's salary + interest for the
// financial year passes ₹20,000, on the whole amount, so the month it crosses catches up earlier months.
// Money a partner takes out is booked on the Bank page to Drawings – Name; money a partner puts in
// goes to their loan (or capital) account.

export const TDS_RATE = 0.10;
export const TDS_THRESHOLD = 20000;
export const SHARED = {
  remuneration: { name: "Partners' Remuneration", group: 'expense', sub_group: 'Indirect Expenses', description: 'Salary to working partners as per the partnership deed', codeFrom: 6800 },
  interest: { name: 'Interest to Partners', group: 'expense', sub_group: 'Indirect Expenses', description: 'Interest on partners\' capital and loans as per the deed', codeFrom: 6810 },
  tds: { name: 'TDS Payable', group: 'liability', sub_group: 'Current Liabilities', description: 'Tax deducted at source', codeFrom: 2300 },
};
export const PER_PARTNER = {
  capital: n => ({ name: `Capital A/c – ${n}`, group: 'equity', sub_group: 'Equity', description: `${n}'s capital in the firm`, codeFrom: 3110 }),
  drawings: n => ({ name: `Drawings – ${n}`, group: 'equity', sub_group: 'Equity', description: `Money ${n} takes out of the firm`, codeFrom: 3210 }),
  loan: n => ({ name: `Loan from – ${n}`, group: 'liability', sub_group: 'Long-term Liabilities', description: `Money ${n} has lent the firm`, codeFrom: 2510 }),
};

const r2 = n => Math.round(n * 100) / 100;
export const fyStart = d => { const [y, m] = String(d).slice(0, 7).split('-').map(Number); return `${m >= 4 ? y : y - 1}-04-01`; };
export const fyLabel = d => { const s = Number(fyStart(d).slice(0, 4)); return `FY ${s}-${String(s + 1).slice(2)}`; };
export const monthEnd = ym => { const [y, m] = ym.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
export const monthLabel = ym => new Date(ym + '-15').toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });

// Credit-minus-debit balance of an account up to (and including) a date.
export function balanceOf(accountId, journalLines, entryDate, upTo = null, skip = null) {
  if (!accountId) return 0;
  let b = 0;
  for (const l of journalLines) {
    if (l.account_id !== accountId) continue;
    if (upTo && (entryDate.get(l.journal_id) || '') > upTo) continue;
    if (skip && skip.has(l.journal_id)) continue;
    b += (l.type === 'credit' ? 1 : -1) * Number(l.amount || 0);
  }
  return r2(b);
}
export const entryDates = journalEntries => new Map(journalEntries.map(e => [e.id, e.entry_date]));

// What the firm owes each partner, and this year's salary / interest / TDS / drawings.
export function partnerSummary(p, { journalEntries, journalLines, accounts, today }) {
  const dates = entryDates(journalEntries);
  const capital = balanceOf(p.capital_account_id, journalLines, dates);
  const drawings = -balanceOf(p.drawings_account_id, journalLines, dates);
  const loan = balanceOf(p.loan_account_id, journalLines, dates);
  const fy = fyStart(today);
  const tdsAcct = accounts.find(a => a.name === SHARED.tds.name)?.id;
  const remAcct = accounts.find(a => a.name === SHARED.remuneration.name)?.id;
  const intAcct = accounts.find(a => a.name === SHARED.interest.name)?.id;
  const mine = new Set(journalEntries.filter(e => e.source === 'partner_month' && e.source_id === p.id && e.entry_date >= fy).map(e => e.id));
  let salary = 0, interest = 0, tds = 0;
  for (const l of journalLines) {
    if (!mine.has(l.journal_id)) continue;
    const a = Number(l.amount || 0);
    if (l.account_id === remAcct && l.type === 'debit') salary += a;
    else if (l.account_id === intAcct && l.type === 'debit') interest += a;
    else if (l.account_id === tdsAcct && l.type === 'credit') tds += a;
  }
  let drawnFy = 0;
  if (p.drawings_account_id) for (const l of journalLines) {
    if (l.account_id === p.drawings_account_id && (dates.get(l.journal_id) || '') >= fy) drawnFy += (l.type === 'debit' ? 1 : -1) * Number(l.amount || 0);
  }
  const booked = [...new Set(journalEntries.filter(e => e.source === 'partner_month' && e.source_id === p.id).map(e => e.entry_date.slice(0, 7)))].sort();
  return { capital, drawings: r2(drawings), loan, owed: r2(capital - drawings + loan), fy: fyLabel(today), salary: r2(salary), interest: r2(interest), tds: r2(tds), drawnFy: r2(drawnFy), lastBooked: booked[booked.length - 1] || '' };
}

// The month's entry for each partner, before anything is saved.
export function planMonth(ym, partners, { journalEntries, journalLines, accounts }) {
  const end = monthEnd(ym), start = `${ym}-01`;
  const dayBefore = new Date(Date.parse(start) - 86400000).toISOString().slice(0, 10);
  const fy = fyStart(end);
  const dates = entryDates(journalEntries);
  const acct = n => accounts.find(a => a.name === n)?.id || null;
  const remAcct = acct(SHARED.remuneration.name), intAcct = acct(SHARED.interest.name), tdsAcct = acct(SHARED.tds.name);
  return partners.filter(p => p.active !== false).map(p => {
    const already = journalEntries.find(e => e.source === 'partner_month' && e.source_id === p.id && e.entry_date.slice(0, 7) === ym);
    const salary = r2(Number(p.monthly_salary || 0));
    // Simple interest, as section 40(b) allows (max 12% a year): on the capital at the start of the
    // financial year, and on the loan actually lent (not on interest already added to it).
    const fyDayBefore = new Date(Date.parse(fy) - 86400000).toISOString().slice(0, 10);
    const ownMonths = new Set(journalEntries.filter(e => e.source === 'partner_month' && e.source_id === p.id).map(e => e.id));
    const capOpen = Math.max(0, balanceOf(p.capital_account_id, journalLines, dates, fyDayBefore));
    const loanOpen = Math.max(0, balanceOf(p.loan_account_id, journalLines, dates, dayBefore, ownMonths));
    const intCap = r2(capOpen * Number(p.capital_interest_pct || 0) / 100 / 12);
    const intLoan = p.loan_account_id ? r2(loanOpen * Number(p.loan_interest_pct || 0) / 100 / 12) : 0;
    // earlier months of this financial year (before this month)
    let before = 0, tdsBefore = 0;
    const earlier = new Set(journalEntries.filter(e => e.source === 'partner_month' && e.source_id === p.id && e.entry_date >= fy && e.entry_date < start).map(e => e.id));
    for (const l of journalLines) {
      if (!earlier.has(l.journal_id)) continue;
      const a = Number(l.amount || 0);
      if ((l.account_id === remAcct || l.account_id === intAcct) && l.type === 'debit') before += a;
      if (l.account_id === tdsAcct && l.type === 'credit') tdsBefore += a;
    }
    const thisMonth = r2(salary + intCap + intLoan);
    const yearTotal = r2(before + thisMonth);
    const tds = yearTotal > TDS_THRESHOLD ? Math.max(0, Math.round(yearTotal * TDS_RATE) - Math.round(tdsBefore)) : 0;
    let capCr = r2(salary + intCap - tds), loanCr = intLoan;
    if (capCr < 0) { loanCr = r2(loanCr + capCr); capCr = 0; }
    const problems = [];
    if (!p.capital_account_id) problems.push('no capital account');
    if (intLoan && !p.loan_account_id) problems.push('no loan account');
    return { partner: p, ym, date: end, already: !!already, salary, intCap, intLoan, capOpen, loanOpen, before: r2(before), yearTotal, tdsBefore: r2(tdsBefore), tds, capCr, loanCr, problems, nothing: thisMonth <= 0 };
  });
}

// Journal lines for one planned row (accounts resolved by the caller).
export function linesFor(row, ids) {
  const L = [];
  const add = (account_id, type, amount, narration) => { if (amount > 0.004) L.push({ account_id, type, amount: r2(amount), narration }); };
  const n = row.partner.name;
  add(ids.remuneration, 'debit', row.salary, `Salary to ${n}`);
  add(ids.interest, 'debit', r2(row.intCap + row.intLoan), `Interest to ${n}`);
  add(row.partner.capital_account_id, 'credit', row.capCr, `${n}: salary${row.intCap ? ' + interest on capital' : ''}${row.tds ? ' less TDS' : ''}`);
  add(row.partner.loan_account_id, 'credit', row.loanCr, `${n}: interest on loan`);
  add(ids.tds, 'credit', row.tds, `TDS on payments to partner ${n}${row.partner.pan ? ` (PAN ${row.partner.pan})` : ''}`);
  return L;
}

// Bank rows: is this card one of the partners? (name or one of their bank names in the group name / narration)
export function partnerFor(text, partners) {
  const t = ` ${String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `;
  for (const p of partners) {
    const names = [p.name, ...String(p.bank_names || '').split(',')].map(s => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()).filter(s => s.length >= 3);
    if (names.some(nm => t.includes(` ${nm} `))) return p;
  }
  return null;
}

// Partners: who they are (share, salary, interest as per the deed), what the firm owes each of them
// (capital − drawings + loan), and the monthly booking of salary / interest / TDS.
import { useMemo, useState } from 'react';
import { ModalShell, StatCard, EmptyState, toast } from '../components/ui.jsx';
import { fmt, fmtDate, today } from '../lib/constants.js';
import { savePartner, bookPartnerMonth } from '../lib/db.js';
import { planMonth, partnerSummary, monthLabel, PER_PARTNER, TDS_THRESHOLD, fyLabel } from '../lib/partners.js';

const dim = { color: 'var(--text3)', fontSize: 12 };
const big = { fontFamily: 'var(--mono)', fontSize: 15, fontWeight: 600 };
const thisMonth = () => today().slice(0, 7);
const prevMonth = ym => { const [y, m] = ym.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; };

export function PartnersView({ partners = [], partnersReady, accounts, journalEntries, journalLines, activeBiz, reload }) {
  const [edit, setEdit] = useState(null);          // partner being added / edited ({} = new)
  const [booking, setBooking] = useState(false);
  const [stmt, setStmt] = useState(null);           // partner whose statement is open
  const mine = partners.filter(p => !activeBiz || p.business_id === activeBiz);
  const active = mine.filter(p => p.active !== false);
  const ctx = { journalEntries, journalLines, accounts, today: today() };
  const sums = useMemo(() => new Map(mine.map(p => [p.id, partnerSummary(p, ctx)])), [mine, journalEntries, journalLines, accounts]); // eslint-disable-line react-hooks/exhaustive-deps
  const shareTotal = active.reduce((s, p) => s + Number(p.share_pct || 0), 0);
  const tot = k => active.reduce((s, p) => s + (sums.get(p.id)?.[k] || 0), 0);

  if (!partnersReady) return (
    <div className="card" style={{ maxWidth: 640 }}>
      <div className="card-title">🤝 Partners: one setup step</div>
      <p style={{ fontSize: 13, lineHeight: 1.6 }}>Run <code>ADD_partners.sql</code> (sql/migrations/010_partners.sql) in the Supabase SQL editor, then refresh this page.</p>
    </div>
  );

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
        <div style={{ ...dim, flex: 1, minWidth: 260, lineHeight: 1.5 }}>
          Salary and interest are booked each month as your partnership deed says (TDS 10% once a partner's total for the year passes {fmt(TDS_THRESHOLD)}).
          Money a partner takes out goes to their <b>Drawings</b>; money they lend the firm to their <b>loan</b> account. Do both from the Bank page.
        </div>
        <button className="btn btn-ghost" disabled={!active.length} onClick={() => setBooking(true)}>📅 Book a month</button>
        <button className="btn btn-primary" onClick={() => setEdit({})}>+ Add partner</button>
      </div>

      {active.length > 0 && Math.abs(shareTotal - 100) > 0.01 && (
        <div className="info-banner" style={{ color: 'var(--amber)' }}>⚠ Profit shares add up to {shareTotal}%, not 100%. Check them against the deed.</div>
      )}

      {active.length > 0 && (
        <div className="stats-grid" style={{ marginBottom: 16 }}>
          <StatCard label="Firm owes partners" value={fmt(tot('owed'))} sub="capital − drawings + loans" color="purple" />
          <StatCard label="Partners' loans" value={fmt(tot('loan'))} sub="lent to the firm" color="blue" />
          <StatCard label={`Salary + interest · ${fyLabel(today())}`} value={fmt(tot('salary') + tot('interest'))} sub="booked so far" color="green" />
          <StatCard label={`TDS deducted · ${fyLabel(today())}`} value={fmt(tot('tds'))} sub="deposit by the 7th of next month" color="amber" />
        </div>
      )}

      {!mine.length && <EmptyState icon="🤝" message="No partners yet" sub="Add each partner with their profit share and monthly salary from the deed." />}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(330px, 1fr))', gap: 14 }}>
        {mine.map(p => {
          const s = sums.get(p.id) || {};
          return (
            <div key={p.id} className="card" style={{ margin: 0, opacity: p.active === false ? 0.55 : 1 }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 4 }}>
                <strong style={{ fontSize: 15 }}>{p.name}</strong>
                <span style={dim}>{Number(p.share_pct || 0)}% share{p.working === false ? ' · not working' : ''}{p.active === false ? ' · inactive' : ''}</span>
              </div>
              <div style={{ ...dim, marginBottom: 12 }}>
                {Number(p.monthly_salary) > 0 ? `Salary ${fmt(p.monthly_salary)}/month` : 'No salary'}
                {Number(p.capital_interest_pct) > 0 && ` · ${p.capital_interest_pct}% on capital`}
                {Number(p.loan_interest_pct) > 0 && ` · ${p.loan_interest_pct}% on loan`}
                {p.pan ? ` · PAN ${p.pan}` : ' · no PAN (TDS 20% without one)'}
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8, marginBottom: 10 }}>
                <div><div style={dim}>Capital</div><div style={big}>{fmt(s.capital)}</div></div>
                <div><div style={dim}>Taken out</div><div style={{ ...big, color: 'var(--red)' }}>{fmt(s.drawings)}</div></div>
                <div><div style={dim}>Loan</div><div style={big}>{p.loan_account_id ? fmt(s.loan) : '—'}</div></div>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', borderTop: '1px solid var(--border)', paddingTop: 8 }}>
                <span style={dim}>Firm owes {p.name.split(' ')[0]}</span>
                <span style={{ ...big, color: s.owed >= 0 ? 'var(--green)' : 'var(--red)' }}>{fmt(s.owed)}</span>
              </div>
              <div style={{ ...dim, marginTop: 6, lineHeight: 1.5 }}>
                {s.fy}: salary {fmt(s.salary)}{s.interest ? ` · interest ${fmt(s.interest)}` : ''} · TDS {fmt(s.tds)} · taken out {fmt(s.drawnFy)}
                <br />{s.lastBooked ? `Booked up to ${monthLabel(s.lastBooked)}` : 'No month booked yet'}
              </div>
              <div style={{ display: 'flex', gap: 6, marginTop: 10 }}>
                <button className="btn btn-ghost btn-sm" onClick={() => setStmt(p)}>📄 Statement</button>
                <button className="btn btn-ghost btn-sm" onClick={() => setEdit(p)}>✏️ Edit</button>
              </div>
            </div>
          );
        })}
      </div>

      {edit && <PartnerModal partner={edit} accounts={accounts.filter(a => !activeBiz || a.business_id === activeBiz)} bizId={activeBiz}
        onClose={() => setEdit(null)} onSaved={() => { setEdit(null); reload(); }} />}
      {booking && <BookMonthModal partners={active} ctx={ctx} bizId={activeBiz} onClose={() => setBooking(false)} onDone={() => { setBooking(false); reload(); }} />}
      {stmt && <StatementModal partner={stmt} ctx={ctx} onClose={() => setStmt(null)} />}
    </div>
  );
}

// ── Add / edit a partner ──────────────────────────────────────────────────────
function PartnerModal({ partner, accounts, bizId, onClose, onSaved }) {
  const isNew = !partner.id;
  const first = s => String(s || '').trim().split(/\s+/)[0]?.toLowerCase() || '';
  const [f, setF] = useState({
    name: partner.name || '', pan: partner.pan || '', share_pct: partner.share_pct ?? '', monthly_salary: partner.monthly_salary ?? '',
    working: partner.working !== false, capital_interest_pct: partner.capital_interest_pct ?? 0, loan_interest_pct: partner.loan_interest_pct ?? 0,
    bank_names: partner.bank_names || '', active: partner.active !== false, notes: partner.notes || '',
    capital_account_id: partner.capital_account_id || (isNew ? 'make' : ''),
    drawings_account_id: partner.drawings_account_id || (isNew ? 'make' : ''),
    loan_account_id: partner.loan_account_id || '',
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const set = k => e => setF(x => ({ ...x, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));
  const byGroup = g => accounts.filter(a => a.group === g).sort((a, b) => a.name.localeCompare(b.name));
  const liabilities = byGroup('liability');
  const nm = f.name.trim() || 'Name';
  // Suggest one of your own loan accounts that mentions this partner
  const suggestLoan = !f.loan_account_id && first(f.name).length >= 3 ? liabilities.find(a => a.name.toLowerCase().includes(first(f.name))) : null;

  async function save() {
    setErr('');
    if (!f.name.trim()) return setErr('Enter the partner\'s name.');
    if (Number(f.capital_interest_pct) > 12) return setErr('Interest on capital can be at most 12% a year for the firm to deduct it.');
    if (f.pan && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(f.pan.toUpperCase())) return setErr('PAN should look like ABCDE1234F.');
    setBusy(true);
    try {
      const make = { capital: f.capital_account_id === 'make', drawings: f.drawings_account_id === 'make', loan: f.loan_account_id === 'make' };
      const row = {
        business_id: partner.business_id || bizId, name: f.name.trim(), pan: f.pan.trim().toUpperCase() || null,
        share_pct: Number(f.share_pct) || 0, monthly_salary: Number(f.monthly_salary) || 0, working: f.working,
        capital_interest_pct: Number(f.capital_interest_pct) || 0, loan_interest_pct: Number(f.loan_interest_pct) || 0,
        bank_names: f.bank_names.trim() || null, active: f.active, notes: f.notes.trim() || null,
        capital_account_id: make.capital ? null : f.capital_account_id || null,
        drawings_account_id: make.drawings ? null : f.drawings_account_id || null,
        loan_account_id: make.loan ? null : f.loan_account_id || null,
      };
      await savePartner(row, partner.id, { accounts, make });
      toast(`${row.name} saved`, 'success');
      onSaved();
    } catch (e) { setErr(e.message || String(e)); setBusy(false); }
  }

  const acctSelect = (k, label, group, makeName, allowNone) => (
    <div className="form-group">
      <label>{label}</label>
      <select aria-label={label} value={f[k]} onChange={set(k)}>
        {allowNone && <option value="">None</option>}
        {!partner[k] && <option value="make">＋ Create “{makeName}”</option>}
        {byGroup(group).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
      </select>
    </div>
  );

  return (
    <ModalShell title={isNew ? '🤝 Add partner' : `✏️ ${partner.name}`} size="modal-lg" onClose={onClose}
      foot={<><button className="btn btn-ghost" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save partner'}</button></>}>
      <div className="form-row cols-3">
        <div className="form-group"><label>Name</label><input aria-label="Partner name" value={f.name} onChange={set('name')} /></div>
        <div className="form-group"><label>PAN</label><input aria-label="PAN" value={f.pan} onChange={e => setF(x => ({ ...x, pan: e.target.value.toUpperCase() }))} placeholder="for TDS" /></div>
        <div className="form-group"><label>Profit share %</label><input aria-label="Profit share" type="number" step="0.01" value={f.share_pct} onChange={set('share_pct')} /></div>
      </div>
      <div className="form-row cols-3">
        <div className="form-group"><label>Salary per month (₹)</label><input aria-label="Monthly salary" type="number" value={f.monthly_salary} onChange={set('monthly_salary')} placeholder="0 = none" /></div>
        <div className="form-group"><label>Interest on capital (% a year)</label><input aria-label="Interest on capital" type="number" step="0.01" max="12" value={f.capital_interest_pct} onChange={set('capital_interest_pct')} /></div>
        <div className="form-group"><label>Interest on loan (% a year)</label><input aria-label="Interest on loan" type="number" step="0.01" value={f.loan_interest_pct} onChange={set('loan_interest_pct')} /></div>
      </div>
      <div className="form-row cols-3">
        {acctSelect('capital_account_id', 'Capital account', 'equity', PER_PARTNER.capital(nm).name, false)}
        {acctSelect('drawings_account_id', 'Drawings account', 'equity', PER_PARTNER.drawings(nm).name, false)}
        <div className="form-group">
          <label>Loan account</label>
          <select aria-label="Loan account" value={f.loan_account_id} onChange={set('loan_account_id')}>
            <option value="">No loan</option>
            {!partner.loan_account_id && <option value="make">＋ Create “{PER_PARTNER.loan(nm).name}”</option>}
            {liabilities.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
          {suggestLoan && <button type="button" className="btn btn-ghost btn-sm" style={{ marginTop: 4 }} onClick={() => setF(x => ({ ...x, loan_account_id: suggestLoan.id }))}>Use “{suggestLoan.name}”?</button>}
        </div>
      </div>
      <div className="form-group">
        <label>Names in bank narrations</label>
        <input aria-label="Bank names" value={f.bank_names} onChange={set('bank_names')} placeholder="e.g. RUSHAIL GUPTA, rushail@okaxis" />
        <div className="hint">So the Bank page knows this partner's payments and fills in their Drawings / loan account.</div>
      </div>
      <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap', fontSize: 13 }}>
        <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}><input type="checkbox" checked={f.working} onChange={set('working')} /> Working partner (salary is only deductible for working partners)</label>
        <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}><input type="checkbox" checked={f.active} onChange={set('active')} /> Active</label>
      </div>
      <div className="form-group" style={{ marginTop: 10 }}><label>Notes</label><input aria-label="Notes" value={f.notes} onChange={set('notes')} placeholder="e.g. deed dated 1 Apr 2026, clause 7" /></div>
      <p className="hint">Salary and interest must be allowed by your partnership deed (or a supplementary deed) from the month you start booking them.</p>
      {err && <p className="err-msg">{err}</p>}
    </ModalShell>
  );
}

// ── Book a month ──────────────────────────────────────────────────────────────
function BookMonthModal({ partners, ctx, bizId, onClose, onDone }) {
  const [ym, setYm] = useState(() => (Number(today().slice(8, 10)) >= 25 ? thisMonth() : prevMonth(thisMonth())));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const rows = useMemo(() => planMonth(ym, partners, ctx), [ym, partners, ctx]);
  const todo = rows.filter(r => !r.already && !r.nothing && !r.problems.length);
  async function book() {
    setBusy(true); setErr('');
    try {
      const n = await bookPartnerMonth(rows, ctx.accounts, bizId);
      toast(`${monthLabel(ym)} booked for ${n} partner${n === 1 ? '' : 's'}`, 'success');
      onDone();
    } catch (e) { setErr(e.message || String(e)); setBusy(false); }
  }
  return (
    <ModalShell title="📅 Book partners' salary & interest" size="modal-xl" onClose={onClose}
      foot={<><button className="btn btn-ghost" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy || !todo.length} onClick={book}>{busy ? 'Booking…' : `Book ${monthLabel(ym)} for ${todo.length} partner${todo.length === 1 ? '' : 's'}`}</button></>}>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 12 }}>
        <label style={dim}>Month</label>
        <input aria-label="Month" type="month" value={ym} onChange={e => e.target.value && setYm(e.target.value)} style={{ padding: '5px 8px' }} />
        <span style={dim}>Booked on {fmtDate(rows[0]?.date)}. Pay it out from the Bank page (to Drawings) whenever you like.</span>
      </div>
      <div className="table-wrap" style={{ margin: 0 }}>
        <table>
          <thead><tr><th>Partner</th><th className="r">Salary</th><th className="r">Interest</th><th className="r">Year so far</th><th className="r">TDS</th><th className="r">To capital</th><th className="r">To loan</th><th></th></tr></thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.partner.id} style={{ opacity: r.already || r.nothing ? 0.55 : 1 }}>
                <td>{r.partner.name}</td>
                <td className="r mono">{fmt(r.salary)}</td>
                <td className="r mono" title={`On capital ${fmt(r.capOpen)} and loan ${fmt(r.loanOpen)}`}>{fmt(r.intCap + r.intLoan)}</td>
                <td className="r mono">{fmt(r.yearTotal)}</td>
                <td className="r mono" style={{ color: r.tds ? 'var(--amber)' : undefined }}>{fmt(r.tds)}</td>
                <td className="r mono">{fmt(r.capCr)}</td>
                <td className="r mono">{r.loanCr ? fmt(r.loanCr) : '—'}</td>
                <td style={{ fontSize: 11.5 }}>
                  {r.already ? <span style={{ color: 'var(--green)' }}>✓ already booked</span>
                    : r.problems.length ? <span style={{ color: 'var(--red)' }}>⚠ {r.problems.join(', ')}: edit the partner</span>
                      : r.nothing ? <span style={dim}>nothing to book</span>
                        : r.tds && r.tdsBefore === 0 && r.before > 0 ? <span style={{ color: 'var(--amber)' }}>passes {fmt(TDS_THRESHOLD)}: TDS covers earlier months too</span> : ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="hint" style={{ marginTop: 10, lineHeight: 1.5 }}>
        Each partner gets one journal entry: Dr Partners' Remuneration / Interest to Partners, Cr their capital (and loan for loan interest), Cr TDS Payable.
        TDS is 10% of the whole year's salary + interest once it passes {fmt(TDS_THRESHOLD)} (20% if there's no PAN: deduct the difference yourself).
        Deposit TDS by the 7th of the next month.
      </p>
      {err && <p className="err-msg">{err}</p>}
    </ModalShell>
  );
}

// ── A partner's statement ───────────────────────────────────────────────────────
function StatementModal({ partner, ctx, onClose }) {
  const mine = { [partner.capital_account_id]: 'Capital', [partner.drawings_account_id]: 'Drawings', [partner.loan_account_id]: 'Loan' };
  delete mine.undefined; delete mine.null;
  const byId = new Map(ctx.journalEntries.map(e => [e.id, e]));
  const rows = ctx.journalLines.filter(l => mine[l.account_id] && byId.has(l.journal_id))
    .map(l => ({ l, e: byId.get(l.journal_id) }))
    .sort((a, b) => a.e.entry_date.localeCompare(b.e.entry_date) || String(a.e.created_at || '').localeCompare(String(b.e.created_at || '')));
  let run = 0;
  const out = rows.map(({ l, e }) => { const d = (l.type === 'credit' ? 1 : -1) * Number(l.amount || 0); run += d; return { l, e, d, run }; });
  return (
    <ModalShell title={`📄 ${partner.name}: statement`} size="modal-xl" onClose={onClose} foot={<button className="btn btn-ghost" onClick={onClose}>Close</button>}>
      <p style={{ ...dim, marginBottom: 10 }}>Everything on {partner.name}'s capital, drawings and loan accounts. “Firm owes” goes up with salary, interest, capital and loans, and down with money taken out.</p>
      {!out.length ? <EmptyState icon="📄" message="Nothing yet" sub="Book a month or post their bank payments to see entries here." /> : (
        <div className="table-wrap" style={{ maxHeight: '60vh', overflow: 'auto', margin: 0 }}>
          <table>
            <thead><tr><th>Date</th><th>Entry</th><th>Account</th><th className="r">Added</th><th className="r">Taken / repaid</th><th className="r">Firm owes</th></tr></thead>
            <tbody>
              {out.map(({ l, e, d, run }) => (
                <tr key={l.id || `${e.id}-${l.account_id}-${l.amount}`}>
                  <td className="mono" style={{ fontSize: 11.5, whiteSpace: 'nowrap' }}>{fmtDate(e.entry_date)}</td>
                  <td style={{ fontSize: 12 }}>{e.description}{l.narration && l.narration !== e.description ? <div style={dim}>{l.narration}</div> : null}</td>
                  <td style={{ fontSize: 12 }}>{mine[l.account_id]}</td>
                  <td className="r mono" style={{ color: 'var(--green)' }}>{d > 0 ? fmt(d) : ''}</td>
                  <td className="r mono" style={{ color: 'var(--red)' }}>{d < 0 ? fmt(-d) : ''}</td>
                  <td className="r mono">{fmt(run)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </ModalShell>
  );
}

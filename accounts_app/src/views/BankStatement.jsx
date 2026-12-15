// BankStatement.jsx — the single Bank page.
//
//   Grouped : every imported bank transaction shows up UNNAMED. You type a name (and pick a category) and press Enter;
//             rows given the same name are merged into one group — nothing is grouped automatically.
//             • Customer / Vendor groups are linked to invoices / bills from the invoice's Record Payment popup
//               ("Link bank payment"); the popup lists the rows you named after that client / vendor first.
//             • Other categories (staff, rent, loan, tax…) can be posted to two accounts you choose, or ignored.
//   Ledger  : the plain running-balance bank ledger (add bank, add transaction).
//
// Nothing here matches or fills in invoice payments automatically.
import { useState, useMemo, useRef } from 'react';
import { fmt, fmtDate } from '../lib/constants.js';
import { ModalShell, StatCard, EmptyState, PillTabs } from '../components/ui.jsx';
import { BankView } from './Operations.jsx';
import { parseICICIXls, parseICICIPdf } from './BankImport.jsx';
import { saveBankTxnsHeldBulk, setBankTxnGroup, postHeldBankTxn, postSplitBankTxn, dismissBankCredit, updateBankTxn, deleteBankTxn } from '../lib/db.js';
import { bankLedgerIds } from '../lib/bankMatch.js';
import { suggestGroups } from '../lib/bankLearn.js';
import { partnerFor } from '../lib/partners.js';
import { EPS, buildCoverage, creditRemaining, filterNewRows, txnDate, journalKeys, normName } from '../lib/bankLinks.js';

const CATEGORIES = [
  { id: '', label: 'Unlabeled' },
  { id: 'customer', label: 'Customer / Buyer' },
  { id: 'vendor', label: 'Vendor / Supplier' },
  { id: 'staff', label: 'Staff / Labour' },
  { id: 'owner', label: 'Owner / Capital' },
  { id: 'loan', label: 'Loan / Bank' },
  { id: 'utility', label: 'Utility / Rent' },
  { id: 'transport', label: 'Transport / Logistics' },
  { id: 'tax', label: 'Tax / Government' },
  { id: 'other', label: 'Other' },
];
const INVOICE_CATS = new Set(['customer', 'vendor']);
// Accounts filled in for you when a group gets one of these categories (you can still change them).
const CAT_DEFAULT_ACCT = { transport: 'Shipping & Freight', staff: 'Wages & Salaries' };
const variantKey = d => String(d || '').toLowerCase().replace(/\d+/g, '').replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();

export function BankStatementView(props) {
  const { bankLinksReady = true } = props;
  const [tab, setTab] = useState('groups');
  if (!bankLinksReady) {
    return (
      <div style={{ maxWidth: 720, background: '#2b1f08', border: '1px solid #5c3d0a', color: '#fbbf24', borderRadius: 8, padding: '10px 14px', fontSize: 12 }}>
        <strong>One-time setup needed.</strong> Run <code>accounts_app/sql/migrations/002</code>, <code>003</code> and <code>004</code> (bank_txn_links, pending_link,
        group_name) in the Supabase SQL editor, then press Refresh.
      </div>
    );
  }
  return (
    <div>
      <div style={{ marginBottom: 12 }}>
        <PillTabs tabs={[{ id: 'groups', label: 'Grouped (import & link)' }, { id: 'ledger', label: 'Ledger' }]} active={tab} onChange={setTab} />
      </div>
      {tab === 'groups' ? <GroupedTab {...props} /> : <BankView {...props} />}
    </div>
  );
}

function GroupedTab({ bankAccounts, bankTransactions = [], parties = [], invoices = [], payments = [], accounts = [], journalEntries = [], bankLinks = [], partners = [], activeBiz, reload }) {
  const [search, setSearch] = useState('');
  const [pendingOnly, setPendingOnly] = useState(true);
  const [nameFilter, setNameFilter] = useState('all');     // all | unnamed | named
  const [open, setOpen] = useState(() => new Set());
  const [ov, setOv] = useState({});                        // optimistic name / category edits: txn id -> { group_name, group_category }
  const [accts, setAccts] = useState({});                  // group key -> { dr, cr }
  const [noBill, setNoBill] = useState(() => new Set());   // vendor / customer cards opened for 'Book without a bill'
  const [upTo, setUpTo] = useState({});                    // group key -> only book rows on or before this date
  const [importOpen, setImportOpen] = useState(false);
  const [busy, setBusy] = useState('');
  const [split, setSplit] = useState(null);                  // { txn, bizId } being split across accounts
  const [editing, setEditing] = useState(null);              // { txn, status } being edited
  const [suggestOpen, setSuggestOpen] = useState(false);     // false | 'button' | 'import'
  const PAGE = 50;
  const [limit, setLimit] = useState(PAGE);                 // cards drawn; more on 'Show more'

  const scopedAccts = useMemo(() => bankAccounts.filter(b => !activeBiz || b.business_id === activeBiz), [bankAccounts, activeBiz]);
  const acctById = useMemo(() => new Map(bankAccounts.map(b => [b.id, b])), [bankAccounts]);
  const txns = useMemo(() => {
    const ids = new Set(scopedAccts.map(b => b.id));
    return bankTransactions.filter(t => ids.has(t.bank_account_id)).map(t => (ov[t.id] ? { ...t, ...ov[t.id] } : t));
  }, [bankTransactions, scopedAccts, ov]);

  const cov = useMemo(() => buildCoverage(bankLinks), [bankLinks]);
  const keys = useMemo(() => journalKeys(journalEntries), [journalEntries]);
  const invById = useMemo(() => new Map(invoices.map(i => [i.id, i])), [invoices]);
  const payById = useMemo(() => new Map(payments.map(p => [p.id, p])), [payments]);
  // Unpaid bills / invoices per party name, to warn before booking a vendor's payments without a bill.
  const openByParty = useMemo(() => {
    const paid = new Map();
    for (const p of payments) paid.set(p.invoice_id, (paid.get(p.invoice_id) || 0) + Number(p.amount || 0));
    const pname = new Map(parties.map(p => [p.id, normName(p.name)]));
    const m = new Map();
    for (const i of invoices) {
      if (i.status === 'cancelled' || i.status === 'draft') continue;
      const due = Number(i.total || 0) - (paid.get(i.id) || 0);
      if (due < 1) continue;
      const k = `${pname.get(i.party_id) || ''}|${i.type === 'purchase' ? 'vendor' : 'customer'}`;
      const e = m.get(k) || m.set(k, { count: 0, due: 0 }).get(k);
      e.count++; e.due += due;
    }
    return m;
  }, [invoices, payments, parties]);
  const linksByBank = useMemo(() => { const m = new Map(); bankLinks.forEach(l => (m.get(l.bank_txn_id) || m.set(l.bank_txn_id, []).get(l.bank_txn_id)).push(l)); return m; }, [bankLinks]);

  const statusOf = t => {
    if (t.link_dismissed) return 'ignored';
    const linked = cov.byBank.get(t.id) || 0;
    if (linked >= Number(t.amount) - EPS) return 'linked';
    if (keys.has(`bank_import:${t.id}`)) return linked > 0 ? 'part' : 'inbooks';
    return linked > 0 ? 'part' : 'pending';
  };
  const isPending = t => { const s = statusOf(t); return s === 'pending' || s === 'part'; };

  // Group ONLY by the name you typed. Rows with no name are one card each.
  const groups = useMemo(() => {
    const m = new Map();
    for (const t of txns) {
      const nm = normName(t.group_name);
      const key = nm ? 'n:' + nm : 'u:' + t.id;
      let g = m.get(key);
      if (!g) { g = { key, named: !!nm, name: (t.group_name || '').trim(), txns: [] }; m.set(key, g); }
      g.txns.push(t);
    }
    return [...m.values()].map(g => {
      g.txns.sort((a, b) => String(txnDate(b)).localeCompare(String(txnDate(a))));
      const pend = g.txns.filter(isPending);
      return {
        ...g,
        category: g.txns.find(t => t.group_category)?.group_category || '',
        latest: txnDate(g.txns[0]) || '',
        pending: pend,
        paid: g.txns.filter(t => t.type === 'debit').reduce((s, t) => s + Number(t.amount), 0),
        received: g.txns.filter(t => t.type === 'credit').reduce((s, t) => s + Number(t.amount), 0),
        variants: new Set(g.txns.map(t => variantKey(t.description))).size,
      };
    }).sort((a, b) => String(b.latest).localeCompare(String(a.latest)) || a.key.localeCompare(b.key));
  }, [txns, cov, keys]); // eslint-disable-line react-hooks/exhaustive-deps

  const q = search.trim().toLowerCase();
  const shown = groups.filter(g => (!pendingOnly || g.pending.length) &&
    (nameFilter === 'all' || (nameFilter === 'named') === g.named) &&
    (!q || g.name.toLowerCase().includes(q) || g.txns.some(t => `${t.description} ${t.reference} ${t.amount}`.toLowerCase().includes(q))));
  const pendingTotal = groups.reduce((s, g) => s + g.pending.length, 0);
  const filterKey = `${q}|${pendingOnly}|${nameFilter}`;
  const lastFilter = useRef(filterKey);
  if (lastFilter.current !== filterKey) { lastFilter.current = filterKey; if (limit !== PAGE) setLimit(PAGE); }
  const suggestions = useMemo(() => suggestGroups(txns, { isPending: t => statusOf(t) === 'pending', normName }), [txns, cov, keys]); // eslint-disable-line react-hooks/exhaustive-deps
  const namedNames = useMemo(() => [...new Set([...txns.map(t => (t.group_name || '').trim()).filter(Boolean), ...parties.map(p => p.name)])].sort(), [txns, parties]);

  const bizOf = g => acctById.get(g.txns[0]?.bank_account_id)?.business_id || activeBiz;
  const patchLocal = (ids, patch) => setOv(o => { const n = { ...o }; ids.forEach(id => { n[id] = { ...(n[id] || {}), ...patch }; }); return n; });

  async function saveName(g, raw) {
    const name = raw.trim();
    if (name === g.name) return;
    const ids = g.txns.map(t => t.id);
    const patch = { group_name: name || null };
    const dbPatch = { name };
    // joining an existing group inherits its category when this row has none
    if (name && !g.category) {
      const other = groups.find(x => x.key !== g.key && x.named && normName(x.name) === normName(name));
      if (other?.category) { patch.group_category = other.category; dbPatch.category = other.category; }
    }
    try { await setBankTxnGroup(ids, dbPatch); patchLocal(ids, patch); }
    catch (e) { alert(e.message || String(e)); }
  }
  async function saveCategory(g, category) {
    const ids = g.txns.map(t => t.id);
    try { await setBankTxnGroup(ids, { category }); patchLocal(ids, { group_category: category || null }); }
    catch (e) { alert(e.message || String(e)); }
  }

  // The two accounts a group posts to: what you picked, else a default for its category.
  // A partner's card (group name matches a partner): money out → their Drawings, money in → their loan (or capital).
  function partnerOf(g) {
    if (g.category !== 'owner') return null;
    return partnerFor(g.name, partners.filter(p => p.active !== false)) || partnerFor(g.pending[0]?.description || g.txns?.[0]?.description || '', partners.filter(p => p.active !== false));
  }
  function acctsFor(g) {
    if (accts[g.key]) return accts[g.key];
    const pt = partnerOf(g);
    if (pt) {
      const nameOf = id => accounts.find(a => a.id === id)?.name || '';
      const bank = accounts.some(a => a.business_id === bizOf(g) && a.name === 'Bank Account') ? 'Bank Account' : '';
      const outAcct = nameOf(pt.drawings_account_id) || nameOf(pt.capital_account_id);
      const inAcct = nameOf(pt.loan_account_id) || nameOf(pt.capital_account_id);
      return g.paid >= g.received ? { dr: outAcct, cr: bank } : { dr: bank, cr: inAcct };
    }
    if (INVOICE_CATS.has(g.category)) {
      const mine = accounts.filter(x => x.business_id === bizOf(g));
      const has = n => mine.some(x => x.name === n);
      if (!has('Bank Account')) return {};
      const cost = ['Raw Materials', 'Purchases', 'Job Work'].find(has) || '';
      const sale = ['Sales Revenue', 'Sales'].find(has) || '';
      return g.category === 'vendor'
        ? (g.paid >= g.received ? { dr: cost, cr: 'Bank Account' } : { dr: 'Bank Account', cr: cost })
        : (g.received >= g.paid ? { dr: 'Bank Account', cr: sale } : { dr: sale, cr: 'Bank Account' });
    }
    const want = CAT_DEFAULT_ACCT[g.category];
    const mine = accounts.filter(x => x.business_id === bizOf(g));
    if (!want || !mine.some(x => x.name === want) || !mine.some(x => x.name === 'Bank Account')) return {};
    return g.paid >= g.received ? { dr: want, cr: 'Bank Account' } : { dr: 'Bank Account', cr: want };
  }
  const rowsToBook = g => {
    const lim = INVOICE_CATS.has(g.category) ? upTo[g.key] : '';
    return lim ? g.pending.filter(t => String(txnDate(t) || '').slice(0, 10) <= lim) : g.pending;
  };
  async function postGroup(g) {
    const a = acctsFor(g);
    const rows = rowsToBook(g);
    if (!a.dr || !a.cr) return alert('Choose both a debit and a credit account.');
    if (!rows.length) return alert('No waiting transactions on or before that date.');
    const warn = INVOICE_CATS.has(g.category) ? '\n\nThese will NOT be linked to any bill / invoice.' : '';
    if (!confirm(`Post ${rows.length} transaction(s) as journal entries?\n\nDr ${a.dr}\nCr ${a.cr}${warn}`)) return;
    setBusy(g.key);
    let ok = 0; const errs = [];
    for (const t of rows) {
      try {
        const res = await postHeldBankTxn(t, a.dr, a.cr, accounts, bizOf(g));
        if (res.skipped) errs.push(`${fmtDate(txnDate(t))} ${fmt(t.amount)}: ${res.skipReason}`); else ok++;
      } catch (e) { errs.push(`${fmtDate(txnDate(t))} ${fmt(t.amount)}: ${e.message}`); }
    }
    setBusy('');
    await reload();
    alert(`${ok} posted${errs.length ? `, ${errs.length} failed:\n${errs.slice(0, 5).join('\n')}` : '.'}`);
  }
  async function ignoreGroup(g) {
    if (!confirm(`Ignore ${g.pending.length} transaction(s)? They stay in the ledger but no journal entry is made.`)) return;
    setBusy(g.key);
    try { for (const t of g.pending) await dismissBankCredit(t.id, true, 'Ignored from Bank import'); await reload(); }
    catch (e) { alert(e.message || String(e)); }
    setBusy('');
  }
  async function removeTxn(t, st) {
    const extra = st === 'inbooks' ? '\n\nIts journal entry from this page is deleted too (entries you made yourself are kept).' : '';
    if (!confirm(`Delete this bank transaction?\n\n${fmtDate(txnDate(t))} · ${t.type === 'debit' ? 'paid' : 'received'} ${fmt(t.amount)}\n${t.description}${extra}`)) return;
    setBusy(t.id);
    try { await deleteBankTxn(t.id); await reload(); } catch (e) { alert(e.message || String(e)); }
    setBusy('');
  }
  async function restore(t) { try { await dismissBankCredit(t.id, false); await reload(); } catch (e) { alert(e.message || String(e)); } }

  return (
    <div>
      <div className="stats-grid" style={{ gridTemplateColumns: 'repeat(4,1fr)', marginBottom: 14 }}>
        <StatCard label="Groups / cards" value={groups.length} sub={`${shown.length} shown`} color="blue" />
        <StatCard label="Transactions" value={txns.length} sub={`${txns.filter(t => !normName(t.group_name)).length} unnamed`} color="purple" />
        <StatCard label="Waiting to be linked / booked" value={pendingTotal} color={pendingTotal ? 'amber' : 'green'} />
        <StatCard label="Linked" value={txns.filter(t => statusOf(t) === 'linked').length} color="green" />
      </div>
      <div className="filter-bar">
        <button className="btn btn-primary" onClick={() => setImportOpen(true)} disabled={!scopedAccts.length}>⬆ Import statement</button>
        <button className="btn btn-ghost" disabled={!suggestions.length} onClick={() => setSuggestOpen('button')}
          title={suggestions.length ? 'Unnamed rows that look like payees you have already grouped' : 'Nothing to suggest — name a few rows first, then new ones from the same payee show up here'}>
          🪄 Suggest groups{suggestions.length ? ` (${suggestions.length})` : ''}
        </button>
        <input placeholder="Search name or narration…" value={search} onChange={e => setSearch(e.target.value)} style={{ ...fld, minWidth: 240 }} />
        <select value={nameFilter} onChange={e => setNameFilter(e.target.value)} style={fld}>
          <option value="all">All cards</option><option value="unnamed">Unnamed only</option><option value="named">Named groups only</option>
        </select>
        <label style={{ fontSize: 12.5, display: 'flex', gap: 6, alignItems: 'center' }}>
          <input type="checkbox" checked={pendingOnly} onChange={e => setPendingOnly(e.target.checked)} /> Only rows still waiting
        </label>
      </div>
      <p style={{ ...dim, margin: '4px 2px 12px' }}>
        Type a name on a card and press Enter — cards with the same name merge into one group. Then link a Customer / Vendor group from
        <strong> Invoices / Purchase Bills → 💰 Record Payment → 🔗 Link bank payment</strong>. Nothing is grouped or matched automatically.
      </p>
      {!scopedAccts.length && <EmptyState icon="🏦" message="No bank account yet" sub="Add one in the Ledger tab, then import a statement here." />}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {shown.slice(0, limit).map(g => {
          const isOpen = open.has(g.key);
          const isParty = INVOICE_CATS.has(g.category);
          const showPost = g.category && (!isParty || noBill.has(g.key));
          const bizAccts = showPost ? accounts.filter(a => a.business_id === bizOf(g)) : [];
          const a = acctsFor(g);
          return (
            <div key={g.key} style={{ background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 12, padding: '16px 20px', contentVisibility: 'auto', containIntrinsicSize: '0 150px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', gap: 20, flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start', flexWrap: 'wrap', minWidth: 0 }}>
                  <div>
                    <div style={lbl}>{g.named ? 'Group name' : 'Name this group'}</div>
                    <input key={g.key + '|' + g.name} list="bank-group-names" defaultValue={g.name} placeholder="Type a name…" style={{ ...fld, width: 230, fontWeight: 600 }}
                      onKeyDown={e => { if (e.key === 'Enter') { saveName(g, e.currentTarget.value); e.currentTarget.blur(); } }} />
                    <div style={{ ...dim, marginTop: 6 }}>Press Enter to save name</div>
                  </div>
                  <div>
                    <div style={lbl}>Type / category routing</div>
                    <select value={g.category} onChange={e => saveCategory(g, e.target.value)} style={{ ...fld, width: 230 }}>
                      {CATEGORIES.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}
                    </select>
                  </div>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div style={{ display: 'flex', gap: 22, fontFamily: 'var(--mono)', fontSize: 13, justifyContent: 'flex-end', marginBottom: 10 }}>
                    <div><div style={lbl}>PAID</div><div style={{ color: g.paid ? 'var(--red)' : 'var(--text3)', fontWeight: 700 }}>{fmt(g.paid)}</div></div>
                    <div><div style={lbl}>RECEIVED</div><div style={{ color: g.received ? 'var(--green)' : 'var(--text3)', fontWeight: 700 }}>{fmt(g.received)}</div></div>
                    <div><div style={lbl}>TXNS</div><div style={{ fontWeight: 700 }}>{g.txns.length}</div></div>
                    <div><div style={lbl}>WAITING</div><div style={{ color: g.pending.length ? 'var(--amber)' : 'var(--text3)', fontWeight: 700 }}>{g.pending.length}</div></div>
                  </div>
                  {g.pending.length === 1 && statusOf(g.pending[0]) === 'pending' && !INVOICE_CATS.has(g.category) && (
                    <button className="btn btn-ghost btn-sm" style={{ marginRight: 6 }} title="Divide this payment across two or more accounts" onClick={() => setSplit({ txn: g.pending[0], bizId: bizOf(g) })}>✂ Split</button>
                  )}
                  {isParty && g.pending.length > 0 && (
                    <button className="btn btn-ghost btn-sm" style={{ marginRight: 6 }} title="For payments with no bill / invoice in the app: book them straight to purchases or sales"
                      onClick={() => setNoBill(o => { const n = new Set(o); n.has(g.key) ? n.delete(g.key) : n.add(g.key); return n; })}>
                      {noBill.has(g.key) ? 'Close' : '📒 Book without a bill'}
                    </button>
                  )}
                  <button className="btn btn-ghost btn-sm" onClick={() => setOpen(o => { const n = new Set(o); n.has(g.key) ? n.delete(g.key) : n.add(g.key); return n; })}>
                    {isOpen ? 'Hide' : 'Show'} transactions
                  </button>
                </div>
              </div>
              <div style={{ ...dim, marginTop: 4, fontFamily: 'var(--mono)', overflowWrap: 'anywhere' }}>
                {g.txns.length === 1 ? g.txns[0].description : g.variants > 1 ? `Merged from ${g.variants} narration variations` : g.txns[0].description}
              </div>

              {showPost && partnerOf(g) && !accts[g.key] && (
                <div style={{ marginTop: 10, fontSize: 12, color: 'var(--text3)' }}>
                  🤝 Partner {partnerOf(g).name}: money out goes to their Drawings, money in to their {partnerOf(g).loan_account_id ? 'loan' : 'capital'} account. Change the accounts if it was something else (e.g. capital introduced).
                </div>
              )}
              {showPost && isParty && (() => {
                const o = openByParty.get(`${normName(g.name)}|${g.category}`);
                return (
                  <div style={{ marginTop: 10, fontSize: 12, lineHeight: 1.5, color: o ? 'var(--amber)' : 'var(--text3)' }}>
                    {o
                      ? <>⚠ {g.name} has {o.count} unpaid {g.category === 'vendor' ? 'bill' : 'invoice'}{o.count === 1 ? '' : 's'} ({fmt(o.due)}) in the app. Payments for those should be linked from the {g.category === 'vendor' ? 'bill' : 'invoice'} instead, or they'll be counted twice. Use “Only up to” to book just the older ones.</>
                      : <>Books these payments straight to {g.category === 'vendor' ? 'purchases' : 'sales'} (no bill / invoice linked). Change the accounts if needed.</>}
                  </div>
                );
              })()}
              {showPost && (
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 10 }}>
                  <select value={a.dr || ''} onChange={e => setAccts(x => ({ ...x, [g.key]: { ...a, dr: e.target.value } }))} style={{ ...fld, flex: 1, minWidth: 170 }}>
                    <option value="">Debit account…</option>{bizAccts.map(x => <option key={x.id} value={x.name}>{x.name}</option>)}
                  </select>
                  <span style={dim}>→</span>
                  <select value={a.cr || ''} onChange={e => setAccts(x => ({ ...x, [g.key]: { ...a, cr: e.target.value } }))} style={{ ...fld, flex: 1, minWidth: 170 }}>
                    <option value="">Credit account…</option>{bizAccts.map(x => <option key={x.id} value={x.name}>{x.name}</option>)}
                  </select>
                  {isParty && (
                    <label style={{ ...dim, display: 'flex', alignItems: 'center', gap: 6 }}>Only up to
                      <input type="date" aria-label="Only up to" value={upTo[g.key] || ''} onChange={e => setUpTo(x => ({ ...x, [g.key]: e.target.value }))} style={{ ...fld, padding: '4px 8px' }} />
                    </label>
                  )}
                  <button className="btn btn-primary btn-sm" disabled={busy === g.key || !rowsToBook(g).length} onClick={() => postGroup(g)}>Post {rowsToBook(g).length} waiting</button>
                  {!isParty && <button className="btn btn-ghost btn-sm" disabled={busy === g.key || !g.pending.length} onClick={() => ignoreGroup(g)}>Ignore</button>}
                </div>
              )}

              {isOpen && (
                <div className="table-wrap" style={{ marginTop: 10, marginBottom: 0 }}>
                  <table>
                    <thead><tr><th>Date</th><th>Narration</th><th className="r">Debit</th><th className="r">Credit</th><th>Status</th><th></th></tr></thead>
                    <tbody>
                      {g.txns.map(t => {
                        const st = statusOf(t);
                        return (
                          <tr key={t.id}>
                            <td className="mono" style={{ fontSize: 11, color: 'var(--text3)' }}>{fmtDate(txnDate(t))}</td>
                            <td style={{ fontSize: 12, maxWidth: 520 }}>{t.description}</td>
                            <td className="r mono" style={{ color: 'var(--red)' }}>{t.type === 'debit' ? fmt(t.amount) : '—'}</td>
                            <td className="r mono" style={{ color: 'var(--green)' }}>{t.type === 'credit' ? fmt(t.amount) : '—'}</td>
                            <td style={{ fontSize: 11.5 }}>
                              {st === 'pending' && <span style={{ color: 'var(--amber)' }}>waiting <button className="btn btn-ghost btn-sm" style={{ marginLeft: 6 }} title="Divide this payment across two or more accounts" onClick={() => setSplit({ txn: t, bizId: bizOf(g) })}>✂ Split</button></span>}
                              {st === 'inbooks' && <span style={{ color: 'var(--text3)' }}>already in books</span>}
                              {st === 'ignored' && <span style={{ color: 'var(--text3)' }}>ignored <button className="btn btn-ghost btn-sm" onClick={() => restore(t)}>Restore</button></span>}
                              {(st === 'linked' || st === 'part') && (
                                <span>
                                  {(linksByBank.get(t.id) || []).map(l => {
                                    const inv = invById.get(payById.get(l.payment_id)?.invoice_id);
                                    return <span key={l.id} style={{ marginRight: 8, color: 'var(--green)' }}>🔗 {inv?.invoice_number || 'payment'} · {fmt(l.amount)}</span>;
                                  })}
                                  {st === 'part' && <span style={{ color: 'var(--amber)' }}>{fmt(creditRemaining(t, cov))} left</span>}
                                </span>
                              )}
                            </td>
                            <td style={{ whiteSpace: 'nowrap', textAlign: 'right' }}>
                              <button className="btn btn-ghost btn-sm" title="Edit this transaction" aria-label="Edit" onClick={() => setEditing({ txn: t, status: st })}>✏️</button>
                              <button className="btn btn-ghost btn-sm" style={{ marginLeft: 4 }} aria-label="Delete"
                                title={st === 'linked' || st === 'part' ? 'Linked to an invoice / bill — unlink it from the payment first' : 'Delete this transaction'}
                                disabled={st === 'linked' || st === 'part' || busy === t.id} onClick={() => removeTxn(t, st)}>🗑</button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          );
        })}
        {shown.length > limit && (
          <button className="btn btn-ghost" style={{ alignSelf: 'center' }} onClick={() => setLimit(l => l + PAGE * 2)}>
            Show more ({shown.length - limit} more card{shown.length - limit === 1 ? '' : 's'})
          </button>
        )}
        {shown.length === 0 && scopedAccts.length > 0 && <EmptyState icon="✅" message={txns.length ? 'Nothing to show' : 'No bank transactions yet'} sub={txns.length ? 'Untick “Only rows still waiting” or change the filter to see more.' : 'Use “Import statement” to bring in a bank statement.'} />}
      </div>
      <datalist id="bank-group-names">{namedNames.map(n => <option key={n} value={n} />)}</datalist>

      {editing && <EditTxnModal txn={editing.txn} locked={editing.status !== 'pending' && editing.status !== 'ignored'} names={namedNames}
        onClose={() => setEditing(null)} onSave={async patch => { await updateBankTxn(editing.txn.id, patch); setEditing(null); setOv({}); await reload(); }} />}
      {suggestOpen && suggestions.length > 0 && <SuggestModal list={suggestions} afterImport={suggestOpen === 'import'} names={namedNames}
        onClose={() => setSuggestOpen(false)}
        onApply={async picks => {
          const by = new Map();
          for (const p of picks) { const k = `${p.group}\u0000${p.category || ''}`; (by.get(k) || by.set(k, { name: p.group, category: p.category, ids: [] }).get(k)).ids.push(p.txn.id); }
          for (const b of by.values()) {
            await setBankTxnGroup(b.ids, b.category ? { name: b.name, category: b.category } : { name: b.name });
            patchLocal(b.ids, b.category ? { group_name: b.name, group_category: b.category } : { group_name: b.name });
          }
          setSuggestOpen(false);
          await reload();
        }} />}
      {split && <SplitModal txn={split.txn} accounts={accounts.filter(a => a.business_id === split.bizId)} onClose={() => setSplit(null)}
        onSave={async (bankName, parts) => {
          const res = await postSplitBankTxn(split.txn, bankName, parts, accounts, split.bizId);
          setSplit(null); await reload();
          if (res.matched) alert(`This bank row was already in your books (${res.matchedRef || 'existing entry'}), so it was linked to that instead of booked again.`);
        }} />}
      {importOpen && <ImportModal accts={scopedAccts} existing={bankTransactions} onClose={() => setImportOpen(false)} onDone={async () => { setImportOpen(false); await reload(); setSuggestOpen('import'); }} />}
    </div>
  );
}

const lbl = { fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: '.06em', marginBottom: 4 };
const dim = { fontSize: 11, color: 'var(--text3)' };
const fld = { background: 'var(--bg3)', border: '1px solid var(--border2)', color: 'var(--text1)', borderRadius: 6, padding: '7px 10px', fontSize: 13 };

function ImportModal({ accts, existing, onClose, onDone }) {
  const [acct, setAcct] = useState(accts[0]?.id || '');
  const [res, setRes] = useState(null);     // { fresh, dupes, name, meta }
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const fileRef = useRef();

  async function onFile(f) {
    if (!f) return;
    setErr(''); setRes(null); setBusy(true);
    try {
      const rows = /\.pdf$/i.test(f.name) ? await parseICICIPdf(f) : await parseICICIXls(f);
      if (!rows.length) throw new Error('No transactions found in that file.');
      const { fresh, dupes } = filterNewRows(rows, existing.filter(t => t.bank_account_id === acct));
      setRes({ fresh, dupes, name: f.name, meta: rows.meta || null });
    } catch (e) { setErr(e.message || String(e)); }
    setBusy(false);
  }
  async function doImport() {
    setBusy(true); setErr('');
    try { await saveBankTxnsHeldBulk(res.fresh, acct); await onDone(); }
    catch (e) { setErr(e.message || String(e)); setBusy(false); }
  }
  return (
    <ModalShell title="Import bank statement" onClose={onClose}
      foot={<><button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !res?.fresh.length} onClick={doImport}>{busy ? 'Working…' : `Import ${res?.fresh.length || 0} transactions`}</button></>}>
      <p style={{ ...dim, marginBottom: 10 }}>
        Rows are saved as they are — no journal entries are made. They are grouped by client / vendor on this page, and each one gets its entry when you link
        it to an invoice or post the group.
      </p>
      <div style={{ marginBottom: 10 }}>
        <div style={lbl}>Bank account</div>
        <select value={acct} onChange={e => { setAcct(e.target.value); setRes(null); }} style={{ width: '100%' }}>
          {accts.map(b => <option key={b.id} value={b.id}>{b.name} — {b.account_number}</option>)}
        </select>
      </div>
      <input ref={fileRef} type="file" accept=".xls,.xlsx,.pdf" onChange={e => onFile(e.target.files?.[0])} />
      {res && (
        <div style={{ marginTop: 12, fontSize: 13 }}>
          <strong>{res.name}</strong>: {res.fresh.length} new, {res.dupes.length} already in the app (skipped).
          {res.meta && (
            <div style={{ marginTop: 8, fontSize: 12, lineHeight: 1.6, background: 'var(--bg3)', borderRadius: 8, padding: '10px 12px' }}>
              <div>{res.meta.format} · {res.meta.count} rows · {fmtDate(res.meta.from)} → {fmtDate(res.meta.to)}</div>
              <div style={{ fontFamily: 'var(--mono)' }}>Debits {fmt(res.meta.totalDebit)} · Credits {fmt(res.meta.totalCredit)} <span style={dim}>(compare with the statement)</span></div>
              {res.meta.balanceMismatches.length === 0 && res.meta.missingSerials.length === 0
                ? <div style={{ color: 'var(--green)' }}>✓ Every row ties to the running balance and no serial numbers are missing — the whole statement was read.</div>
                : <div style={{ color: 'var(--amber)' }}>⚠ {res.meta.balanceMismatches.length ? `${res.meta.balanceMismatches.length} row(s) don't tie to the running balance (Sr ${res.meta.balanceMismatches.slice(0, 8).join(', ')}). ` : ''}{res.meta.missingSerials.length ? `Missing Sr no.: ${res.meta.missingSerials.join(', ')}. ` : ''}Check these before importing.</div>}
            </div>
          )}
        </div>
      )}
      {err && <p className="err-msg">{err}</p>}
    </ModalShell>
  );
}

// Divide one bank row across several accounts. The parts must add up to the bank amount.
function SplitModal({ txn, accounts, onClose, onSave }) {
  const amount = Number(txn.amount);
  const out = txn.type === 'debit';
  const bankIds = useMemo(() => bankLedgerIds(accounts), [accounts]);
  const names = useMemo(() => accounts.map(a => a.name).sort((a, b) => a.localeCompare(b)), [accounts]);
  const otherNames = useMemo(() => accounts.filter(a => !bankIds.has(a.id)).map(a => a.name).sort((a, b) => a.localeCompare(b)), [accounts, bankIds]);
  const defBank = accounts.find(a => /bank account/i.test(a.name))?.name || accounts.find(a => bankIds.has(a.id))?.name || '';
  const [bank, setBank] = useState(defBank);
  const [parts, setParts] = useState([{ account: '', amount: '', note: '' }, { account: '', amount: '', note: '' }]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const r2 = n => Math.round(n * 100) / 100;
  const used = r2(parts.reduce((s, p) => s + (Number(p.amount) || 0), 0));
  const left = r2(amount - used);
  const filled = parts.filter(p => p.account && Number(p.amount) > 0);
  const ok = bank && filled.length >= 1 && Math.abs(left) < 0.005 && filled.length === parts.filter(p => p.account || p.amount).length;
  const set = (i, k, v) => setParts(ps => ps.map((p, j) => j === i ? { ...p, [k]: v } : p));
  const fillRest = i => set(i, 'amount', String(r2((Number(parts[i].amount) || 0) + left)));
  async function save() {
    setBusy(true); setErr('');
    try { await onSave(bank, filled); } catch (e) { setErr(e.message || String(e)); setBusy(false); }
  }
  return (
    <ModalShell title="✂ Split this payment" onClose={onClose}
      foot={<><button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={!ok || busy} onClick={save}>{busy ? 'Saving…' : `Book in ${filled.length} part${filled.length === 1 ? '' : 's'}`}</button></>}>
      <div style={{ background: 'var(--bg3)', borderRadius: 8, padding: '10px 12px', marginBottom: 12 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
          <span style={dim}>{fmtDate(txnDate(txn))} · {out ? 'money out' : 'money in'}</span>
          <strong style={{ fontFamily: 'var(--mono)', color: out ? 'var(--red)' : 'var(--green)' }}>{fmt(amount)}</strong>
        </div>
        <div style={{ fontSize: 12, marginTop: 4, overflowWrap: 'anywhere' }}>{txn.description}</div>
      </div>
      <div style={{ marginBottom: 12 }}>
        <div style={lbl}>{out ? 'Paid from' : 'Received into'}</div>
        <select value={bank} onChange={e => setBank(e.target.value)} style={{ ...fld, width: '100%' }}>
          <option value="">Choose the bank account…</option>{names.map(n => <option key={n} value={n}>{n}</option>)}
        </select>
      </div>
      <div style={lbl}>{out ? 'What it was for' : 'What it was for'} — the parts must add up to {fmt(amount)}</div>
      {parts.map((p, i) => (
        <div key={i} style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 6, flexWrap: 'wrap' }}>
          <select aria-label={`Account ${i + 1}`} value={p.account} onChange={e => set(i, 'account', e.target.value)} style={{ ...fld, flex: '2 1 180px' }}>
            <option value="">Account…</option>{otherNames.map(n => <option key={n} value={n}>{n}</option>)}
          </select>
          <input aria-label={`Amount ${i + 1}`} type="number" min="0" step="0.01" placeholder="Amount" value={p.amount} onChange={e => set(i, 'amount', e.target.value)} style={{ ...fld, width: 120, fontFamily: 'var(--mono)' }} />
          <input aria-label={`Note ${i + 1}`} placeholder="Note (optional)" value={p.note} onChange={e => set(i, 'note', e.target.value)} style={{ ...fld, flex: '1 1 120px' }} />
          {Math.abs(left) >= 0.005 && <button className="btn btn-ghost btn-sm" title="Put the rest here" onClick={() => fillRest(i)}>= rest</button>}
          {parts.length > 1 && <button className="btn btn-ghost btn-sm" title="Remove" onClick={() => setParts(ps => ps.filter((_, j) => j !== i))}>✕</button>}
        </div>
      ))}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 8 }}>
        <button className="btn btn-ghost btn-sm" onClick={() => setParts(ps => [...ps, { account: '', amount: '', note: '' }])}>+ Add another part</button>
        <span style={{ fontFamily: 'var(--mono)', fontSize: 13, color: Math.abs(left) < 0.005 ? 'var(--green)' : 'var(--amber)' }}>
          {Math.abs(left) < 0.005 ? '✓ Adds up' : left > 0 ? `${fmt(left)} still to split` : `${fmt(-left)} too much`}
        </span>
      </div>
      <p style={{ ...dim, marginTop: 10 }}>Saved as one journal entry: {out ? 'each account debited, the bank credited' : 'the bank debited, each account credited'} with the full {fmt(amount)}.</p>
      {err && <p className="err-msg">{err}</p>}
    </ModalShell>
  );
}

// Fix a wrong bank transaction. Money fields are locked once it is in the books or linked.
function EditTxnModal({ txn, locked, names, onClose, onSave }) {
  const [f, setF] = useState({
    txn_date: String(txnDate(txn) || '').slice(0, 10), description: txn.description || '', reference: txn.reference || '',
    type: txn.type, amount: String(txn.amount), group_name: txn.group_name || '',
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const set = k => e => setF(x => ({ ...x, [k]: e.target.value }));
  async function save() {
    setBusy(true); setErr('');
    const patch = { description: f.description, reference: f.reference, group_name: f.group_name };
    if (!locked) Object.assign(patch, { txn_date: f.txn_date, type: f.type, amount: f.amount });
    try { await onSave(patch); } catch (e) { setErr(e.message || String(e)); setBusy(false); }
  }
  return (
    <ModalShell title="✏️ Edit bank transaction" onClose={onClose}
      foot={<><button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save'}</button></>}>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
        <div><div style={lbl}>Date</div><input aria-label="Date" type="date" value={f.txn_date} disabled={locked} onChange={set('txn_date')} style={{ ...fld, width: '100%' }} /></div>
        <div><div style={lbl}>Money</div>
          <select aria-label="Money in or out" value={f.type} disabled={locked} onChange={set('type')} style={{ ...fld, width: '100%' }}>
            <option value="debit">Paid (money out)</option><option value="credit">Received (money in)</option>
          </select></div>
        <div><div style={lbl}>Amount</div><input aria-label="Amount" type="number" min="0" step="0.01" value={f.amount} disabled={locked} onChange={set('amount')} style={{ ...fld, width: '100%', fontFamily: 'var(--mono)' }} /></div>
        <div><div style={lbl}>Reference / UTR</div><input aria-label="Reference" value={f.reference} onChange={set('reference')} style={{ ...fld, width: '100%' }} /></div>
      </div>
      <div style={{ marginTop: 10 }}><div style={lbl}>Narration</div><input aria-label="Narration" value={f.description} onChange={set('description')} style={{ ...fld, width: '100%' }} /></div>
      <div style={{ marginTop: 10 }}><div style={lbl}>Group</div>
        <input aria-label="Group" list="bank-edit-names" value={f.group_name} placeholder="Leave empty to take it out of the group" onChange={set('group_name')} style={{ ...fld, width: '100%' }} />
        <datalist id="bank-edit-names">{names.map(n => <option key={n} value={n} />)}</datalist>
        <div style={{ ...dim, marginTop: 4 }}>Wrong group? Type the right name, or clear it to make it its own card.</div>
      </div>
      {locked && <p style={{ ...dim, marginTop: 10, color: 'var(--amber)' }}>This one is already in your books or linked, so date, amount and in/out are locked. To change them, delete it and add it again.</p>}
      {err && <p className="err-msg">{err}</p>}
    </ModalShell>
  );
}

// The rows the app thinks belong to groups you already made. You tick what's right; only those are named.
function SuggestModal({ list, afterImport, names, onClose, onApply }) {
  const [rows, setRows] = useState(() => list.map(s => ({ ...s, on: s.level === 'strong' })));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const picked = rows.filter(r => r.on && r.group.trim());
  const groupsHit = new Set(picked.map(r => r.group.trim().toLowerCase())).size;
  const setRow = (i, patch) => setRows(rs => rs.map((r, j) => j === i ? { ...r, ...patch } : r));
  const allOn = rows.every(r => r.on);
  async function apply() {
    setBusy(true); setErr('');
    try { await onApply(picked.map(r => ({ ...r, group: r.group.trim() }))); } catch (e) { setErr(e.message || String(e)); setBusy(false); }
  }
  const catWord = { customer: 'Customer', vendor: 'Vendor', staff: 'Staff', owner: 'Owner', loan: 'Loan', utility: 'Utility / Rent', transport: 'Transport', tax: 'Tax', other: 'Other' };
  return (
    <ModalShell size="modal-xl" title={afterImport ? `🪄 ${list.length} new row${list.length === 1 ? '' : 's'} look like payees you know` : '🪄 Suggested groups'} onClose={onClose}
      foot={<><button className="btn btn-ghost" onClick={onClose}>Not now</button>
        <button className="btn btn-primary" disabled={busy || !picked.length} onClick={apply}>{busy ? 'Saving…' : `Group ${picked.length} row${picked.length === 1 ? '' : 's'}${groupsHit ? ` into ${groupsHit} group${groupsHit === 1 ? '' : 's'}` : ''}`}</button></>}>
      <p style={{ ...dim, marginBottom: 10 }}>
        Matched from rows you've already named: same UPI ID or the same name in the narration. Nothing changes until you press the button.
        Rows only marked <span style={{ color: 'var(--amber)' }}>similar</span> start unticked; check them first. Grouping only names them; you still post them from the card.
      </p>
      <div className="table-wrap" style={{ maxHeight: '55vh', overflow: 'auto', margin: 0 }}>
        <table>
          <thead><tr>
            <th style={{ width: 28 }}><input type="checkbox" aria-label="Tick all" checked={allOn} onChange={e => setRows(rs => rs.map(r => ({ ...r, on: e.target.checked })))} /></th>
            <th>Date</th><th>Narration</th><th className="r">Amount</th><th>Group</th><th>Why</th>
          </tr></thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={r.txn.id} style={{ opacity: r.on ? 1 : 0.6 }}>
                <td><input type="checkbox" aria-label={`Use suggestion ${i + 1}`} checked={r.on} onChange={e => setRow(i, { on: e.target.checked })} /></td>
                <td className="mono" style={{ fontSize: 11, color: 'var(--text3)', whiteSpace: 'nowrap' }}>{fmtDate(txnDate(r.txn))}</td>
                <td style={{ fontSize: 11.5, maxWidth: 300, overflowWrap: 'anywhere' }}>{r.txn.description}</td>
                <td className="r mono" style={{ color: r.txn.type === 'debit' ? 'var(--red)' : 'var(--green)', whiteSpace: 'nowrap' }}>{r.txn.type === 'debit' ? '−' : '+'}{fmt(r.txn.amount)}</td>
                <td>
                  <input aria-label={`Group ${i + 1}`} list="bank-suggest-names" value={r.group} onChange={e => setRow(i, { group: e.target.value })} style={{ ...fld, width: 150, padding: '4px 8px', fontSize: 12 }} />
                  {r.category && <div style={{ ...dim, marginTop: 2 }}>{catWord[r.category] || r.category}</div>}
                </td>
                <td style={{ fontSize: 11, color: r.level === 'strong' ? 'var(--green)' : 'var(--amber)' }}>{r.level === 'strong' ? '✓ ' : '≈ '}{r.why}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <datalist id="bank-suggest-names">{names.map(n => <option key={n} value={n} />)}</datalist>
      {err && <p className="err-msg">{err}</p>}
    </ModalShell>
  );
}

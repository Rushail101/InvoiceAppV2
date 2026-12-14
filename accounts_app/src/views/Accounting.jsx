import { useState, useMemo, useEffect, useRef } from 'react';
import { fmt, fmtDate, today, DEFAULT_ACCOUNTS, getFY, fyRange, recentFYs, invoiceDue } from '../lib/constants.js';
import { saveAccount, saveJournal, deleteJournal, seedAccounts, repostBankTxnJournal } from '../lib/db.js';
import { planManualCleanup } from '../lib/manualCleanup.js';
import { Badge, ModalShell, FG, EmptyState, StatCard, AccountSelect, toast } from '../components/ui.jsx';
import { findDuplicateJournalEntry, jeAmount } from '../lib/tally.js';

// ─── CHART OF ACCOUNTS ────────────────────────────────────────────────────────
export function ChartOfAccountsView({ accounts, businesses, activeBiz, reload, journalLines = [] }) {
  const [showModal, setShowModal] = useState(false);
  const [editAcc, setEditAcc] = useState(null);
  const [seeding, setSeeding] = useState(false);

  const filtered = activeBiz ? accounts.filter(a => a.business_id === activeBiz) : accounts;
  const groups = ['asset', 'liability', 'equity', 'income', 'expense'];

  async function handleSeed() {
    if (!activeBiz) { alert('Select a business first'); return; }
    if (!confirm('Add the standard Chart of Accounts? Accounts this business already has (same name) are skipped.')) return;
    setSeeding(true);
    try {
      const n = await seedAccounts(activeBiz, DEFAULT_ACCOUNTS, accounts);
      toast(n ? `${n} account${n === 1 ? '' : 's'} added` : 'All default accounts already exist', n ? 'success' : 'info');
      reload();
    }
    catch (e) { toast(e.message, 'error'); }
    setSeeding(false);
  }

  // The modal's own Business picker used to be ignored (always saved to the
  // sidebar's business); it's respected now.
  async function handleSave(data, id) {
    await saveAccount({ ...data, business_id: data.business_id || activeBiz || businesses[0]?.id }, id);
    toast(`Account ${data.code} ${data.name} saved`, 'success');
    reload();
  }
  const balance = useMemo(() => {
    const m = {};
    journalLines.forEach(l => { m[l.account_id] = (m[l.account_id] || 0) + (l.type === 'debit' ? 1 : -1) * Number(l.amount || 0); });
    return m;
  }, [journalLines]);

  return (
    <>
      <div className="filter-bar">
        <button className="btn btn-ghost btn-sm" onClick={handleSeed} disabled={seeding}>{seeding ? 'Seeding…' : '⚡ Seed Default Accounts'}</button>
        <button className="btn btn-primary" onClick={() => { setEditAcc(null); setShowModal(true); }}>+ Add Account</button>
      </div>

      {groups.map(grp => {
        const grpAccs = filtered.filter(a => a.group === grp);
        if (!grpAccs.length) return null;
        return (
          <div key={grp} style={{ marginBottom: 16 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
              <Badge status={grp} />
              <span style={{ fontSize: 11, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: '.06em' }}>{grp}</span>
            </div>
            <div className="table-wrap">
              <table>
                <thead><tr><th>Code</th><th>Name</th><th>Sub-Group</th><th>Description</th><th className="r">Balance</th><th>Actions</th></tr></thead>
                <tbody>
                  {grpAccs.map(a => (
                    <tr key={a.id}>
                      <td className="mono" style={{ color: 'var(--accent)', fontSize: 11 }}>{a.code}</td>
                      <td style={{ fontWeight: 500 }}>{a.name}</td>
                      <td style={{ fontSize: 11, color: 'var(--text2)' }}>{a.sub_group || '—'}</td>
                      <td style={{ fontSize: 11, color: 'var(--text3)' }}>{a.description || '—'}</td>
                      <td className="r mono" style={{ fontSize: 11.5 }}>{(() => {
                        const raw = balance[a.id] || 0;
                        const v = ['asset', 'expense'].includes(a.group) ? raw : -raw; // shown on its normal side
                        return Math.abs(v) < 0.005 ? <span style={{ color: 'var(--text3)' }}>—</span> : <span style={{ color: v < 0 ? 'var(--red)' : 'var(--text)' }}>{v < 0 ? '−' : ''}{fmt(Math.abs(v))}</span>;
                      })()}</td>
                      <td><button className="btn btn-ghost btn-sm" onClick={() => { setEditAcc(a); setShowModal(true); }}>Edit</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        );
      })}

      {filtered.length === 0 && <EmptyState icon="📒" message="No accounts yet" sub='Click "Seed Default Accounts" to get started with a standard chart of accounts' />}

      {showModal && (
        <AccountModal onClose={() => setShowModal(false)} onSave={handleSave} editData={editAcc} businesses={businesses} activeBiz={activeBiz} />
      )}
    </>
  );
}

function AccountModal({ onClose, onSave, editData, businesses, activeBiz }) {
  const [f, setF] = useState({
    code: editData?.code || '',
    name: editData?.name || '',
    group: editData?.group || 'asset',
    sub_group: editData?.sub_group || '',
    description: editData?.description || '',
    business_id: editData?.business_id || activeBiz || businesses[0]?.id || '',
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const subGroups = {
    asset: ['Current Assets', 'Fixed Assets', 'Investments'],
    liability: ['Current Liabilities', 'Long-term Liabilities'],
    equity: ['Equity'],
    income: ['Direct Income', 'Indirect Income'],
    expense: ['Direct Expenses', 'Indirect Expenses'],
  };

  async function save() {
    if (!f.name.trim() || !f.code.trim()) { setErr('Code and name are required'); return; }
    setBusy(true); setErr('');
    try { await onSave(f, editData?.id); onClose(); }
    catch (e) { setErr(e.message); }
    setBusy(false);
  }

  return (
    <ModalShell title={editData ? 'Edit Account' : 'Add Account'} onClose={onClose}
      foot={<><button className="btn btn-ghost" onClick={onClose}>Cancel</button><button className="btn btn-primary" onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Save'}</button></>}>
      <div className="form-row cols-2">
        <FG label="Account Code *"><input value={f.code} onChange={e => setF(x => ({ ...x, code: e.target.value }))} placeholder="e.g. 1010" /></FG>
        <FG label="Group *">
          <select value={f.group} onChange={e => setF(x => ({ ...x, group: e.target.value, sub_group: '' }))}>
            {['asset', 'liability', 'equity', 'income', 'expense'].map(g => <option key={g} value={g}>{g.charAt(0).toUpperCase() + g.slice(1)}</option>)}
          </select>
        </FG>
      </div>
      <div className="form-row">
        <FG label="Account Name *"><input value={f.name} onChange={e => setF(x => ({ ...x, name: e.target.value }))} /></FG>
      </div>
      <div className="form-row cols-2">
        <FG label="Sub-Group">
          <select value={f.sub_group} onChange={e => setF(x => ({ ...x, sub_group: e.target.value }))}>
            <option value="">Select…</option>
            {(subGroups[f.group] || []).map(s => <option key={s} value={s}>{s}</option>)}
          </select>
        </FG>
        {businesses.length > 1 && <FG label="Business">
          <select value={f.business_id} onChange={e => setF(x => ({ ...x, business_id: e.target.value }))}>
            {businesses.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        </FG>}
      </div>
      <FG label="Description"><textarea value={f.description} onChange={e => setF(x => ({ ...x, description: e.target.value }))} /></FG>
      {(f.group === 'asset' || f.group === 'liability') && !f.sub_group && <p className="warn-msg">Pick a sub-group so it lands in the right Balance Sheet section (blank counts as Current).</p>}
      {err && <p className="err-msg">{err}</p>}
    </ModalShell>
  );
}

// ─── JOURNAL VOUCHERS ────────────────────────────────────────────────────────
const SOURCE_LABEL = { manual: 'Manual', bank_import: 'Bank import', expense: 'Expense', reversal: 'Reversal', payment: 'Payment' };

export function JournalView({ journalEntries, journalLines, accounts, businesses, activeBiz, reload, expenses, payments, invoices = [], bankTransactions = [], bankAccounts = [] }) {
  const [showModal, setShowModal] = useState(false);
  const [showCleanup, setShowCleanup] = useState(false);
  const [modalMode, setModalMode] = useState('new'); // 'new' | 'edit' | 'duplicate'
  const [modalEntry, setModalEntry] = useState(null);
  const [expandedId, setExpandedId] = useState(null);
  const [search, setSearch] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [sourceFilter, setSourceFilter] = useState('');
  const [selected, setSelected] = useState(() => new Set());
  const JV_PAGE = 200;
  const [limit, setLimit] = useState(JV_PAGE);               // rows drawn; the rest on 'Show more'
  const jvFilterKey = `${search}|${dateFrom}|${dateTo}|${sourceFilter}`;
  const lastJvFilter = useRef(jvFilterKey);
  if (lastJvFilter.current !== jvFilterKey) { lastJvFilter.current = jvFilterKey; if (limit !== JV_PAGE) setLimit(JV_PAGE); }

  const bizFiltered = activeBiz ? journalEntries.filter(j => j.business_id === activeBiz) : journalEntries;

  const linesByJournal = {};
  (journalLines || []).forEach(l => { (linesByJournal[l.journal_id] ??= []).push(l); });

  const acctName = id => accounts.find(a => a.id === id)?.name || id;

  // An auto-posted journal entry's own created_at can lag behind when the
  // expense/payment was actually entered — e.g. if the entry was created
  // later by the "Re-post" tool on Journal Health. The expense/payment row
  // itself is the reliable timestamp (it's never touched by a repost), so
  // look it up by source_id and prefer that for ordering when available.
  const expenseById = {}; (expenses || []).forEach(e => { expenseById[e.id] = e; });
  const paymentById = {}; (payments || []).forEach(p => { paymentById[p.id] = p; });
  function entryOrderKey(j) {
    if (j.source === 'expense' && expenseById[j.source_id]) return expenseById[j.source_id].created_at || j.created_at;
    if (j.source === 'payment' && paymentById[j.source_id]) return paymentById[j.source_id].created_at || j.created_at;
    return j.created_at;
  }

  // Link each entry to the reversal that reverses it (if any), so both
  // sides of a cancel-each-other-out pair can show a badge pointing at
  // the other one.
  const byId = {};
  bizFiltered.forEach(e => { byId[e.id] = e; });
  const reversalByOriginal = {};
  bizFiltered.forEach(e => { if (e.source === 'reversal' && e.source_id) reversalByOriginal[e.source_id] = e; });

  function applyPreset(preset) {
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    if (preset === 'today') { setDateFrom(iso(now)); setDateTo(iso(now)); }
    else if (preset === 'this_month') { setDateFrom(iso(new Date(now.getFullYear(), now.getMonth(), 1))); setDateTo(iso(now)); }
    else if (preset === 'last_month') { setDateFrom(iso(new Date(now.getFullYear(), now.getMonth() - 1, 1))); setDateTo(iso(new Date(now.getFullYear(), now.getMonth(), 0))); }
    else if (preset === 'this_fy') {
      // Indian financial year: Apr 1 – Mar 31
      const fyStartYear = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
      setDateFrom(iso(new Date(fyStartYear, 3, 1))); setDateTo(iso(now));
    }
    else { setDateFrom(''); setDateTo(''); }
  }

  // Only true sequential vouchers (manually created "JV-36", "JV-036" style
  // references) get treated as a real sequence number. Auto-posted entries
  // from Payments/Expenses/Bank Import use references like "PAY-b5492218" —
  // the first 8 chars of a random ID, not a counter — so their trailing
  // digits are effectively random and must NOT be used to order them.
  function refNum(j) {
    const m = (j.reference || '').match(/^JV-?0*(\d+)$/i);
    return m ? parseInt(m[1], 10) : null;
  }

  const filtered = bizFiltered.filter(j => {
    if (dateFrom && j.entry_date < dateFrom) return false;
    if (dateTo && j.entry_date > dateTo) return false;
    const src = j.source || 'manual';
    if (sourceFilter && src !== sourceFilter) return false;
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      const lines = linesByJournal[j.id] || [];
      const hay = [j.description, j.reference, ...lines.map(l => l.narration), ...lines.map(l => acctName(l.account_id))]
        .filter(Boolean).join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }).sort((a, b) => {
    // Primary sort is always the entry date, newest first — this is the
    // ordering someone actually expects on a ledger. The voucher number is
    // only used to break ties *within* the same date (e.g. several JV
    // entries posted the same day), never to override the date itself.
    const dcmp = (b.entry_date || '').localeCompare(a.entry_date || '');
    if (dcmp !== 0) return dcmp;
    const na = refNum(a), nb = refNum(b);
    if (na != null && nb != null && na !== nb) return nb - na;      // both numbered → higher number first
    if (na != null && nb == null) return -1;                        // numbered before un-numbered
    if (na == null && nb != null) return 1;
    // Neither has a real voucher number (the normal case for auto-posted
    // expense/payment/bank-import entries, whose "reference" is a random
    // hex suffix like EXP-edda0efd — sorting by that string alphabetically
    // is indistinguishable from random order). Use the true entry-order key
    // (source record's created_at when we have one) instead.
    return (entryOrderKey(b) || '').localeCompare(entryOrderKey(a) || '');
  });

  async function handleSave(entry, lines, id) {
    await saveJournal(entry, lines, id);
    reload();
  }

  function toCSV(headers, rows) {
    const lines = [headers.join(','), ...rows.map(r => r.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','))];
    return lines.join('\n');
  }

  function download(csv, filename) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' }));
    a.download = filename; a.click();
  }

  // One row per journal entry — good for a quick scan of what's there and
  // spotting gaps in the JV number sequence (e.g. JV-030 then JV-032 with no
  // JV-031 anywhere tells you something's missing).
  function exportSummaryCSV() {
    const rows = filtered.map(j => {
      const lines = linesByJournal[j.id] || [];
      const totalDr = lines.filter(l => l.type === 'debit').reduce((s, l) => s + Number(l.amount), 0);
      const totalCr = lines.filter(l => l.type === 'credit').reduce((s, l) => s + Number(l.amount), 0);
      return [j.entry_date, j.reference || '', SOURCE_LABEL[j.source || 'manual'] || j.source, j.description, totalDr.toFixed(2), totalCr.toFixed(2), lines.length];
    });
    download(toCSV(['Date', 'Reference', 'Source', 'Description', 'Debit Total', 'Credit Total', 'Line Count'], rows), `journal_summary_${today()}.csv`);
  }

  // One row per ledger line — the actual audit-trail view, showing exactly
  // which account each amount hit. Cross-check against your bank statement
  // or Chart of Accounts to catch anything that didn't get posted.
  function exportDetailCSV() {
    const rows = [];
    filtered.forEach(j => {
      const lines = linesByJournal[j.id] || [];
      lines.forEach(l => {
        rows.push([j.entry_date, j.reference || '', SOURCE_LABEL[j.source || 'manual'] || j.source, j.description, acctName(l.account_id), l.type === 'debit' ? 'Dr' : 'Cr', Number(l.amount).toFixed(2), l.narration || '']);
      });
    });
    download(toCSV(['Date', 'Reference', 'Source', 'Entry Description', 'Account', 'Dr/Cr', 'Amount', 'Line Narration'], rows), `journal_detail_${today()}.csv`);
  }

  async function del(id) {
    if (!confirm('Delete this journal entry?')) return;
    await deleteJournal(id);
    reload();
  }

  function toggleSelected(id) {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  function toggleSelectAllFiltered() {
    setSelected(prev => {
      const allSelected = filtered.length > 0 && filtered.every(j => prev.has(j.id));
      if (allSelected) return new Set();
      return new Set(filtered.map(j => j.id));
    });
  }

  async function bulkDelete() {
    const ids = Array.from(selected);
    if (!ids.length) return;
    if (!confirm(`Delete ${ids.length} journal ${ids.length === 1 ? 'entry' : 'entries'}? This can't be undone.`)) return;
    // Sequential, not Promise.all — these are real accounting deletions and
    // we'd rather have a clear partial result (and know exactly which ones
    // went through) than a batch of concurrent requests fighting for the
    // same tables.
    const failed = [];
    for (const id of ids) {
      try { await deleteJournal(id); }
      catch (e) { failed.push({ id, message: e.message }); }
    }
    setSelected(new Set());
    reload();
    if (failed.length) {
      alert(`${ids.length - failed.length} of ${ids.length} deleted. ${failed.length} failed:\n${failed.map(f => f.message).join('\n')}`);
    }
  }

  function openNew() { setModalMode('new'); setModalEntry(null); setShowModal(true); }
  function openEdit(j) { setModalMode('edit'); setModalEntry({ entry: j, lines: linesByJournal[j.id] || [] }); setShowModal(true); }
  function openDuplicate(j) { setModalMode('duplicate'); setModalEntry({ entry: j, lines: linesByJournal[j.id] || [] }); setShowModal(true); }
  function openReverse(j) { setModalMode('reverse'); setModalEntry({ entry: j, lines: linesByJournal[j.id] || [] }); setShowModal(true); }

  const filteredTotal = filtered.reduce((s, j) => s + (linesByJournal[j.id] || []).filter(l => l.type === 'debit').reduce((s2, l) => s2 + Number(l.amount), 0), 0);

  return (
    <>
      <div className="filter-bar">
        <input placeholder="Search description, reference, account…" value={search} onChange={e => setSearch(e.target.value)} />
        <input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} style={{ maxWidth: 145 }} title="From date" />
        <input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} style={{ maxWidth: 145 }} title="To date" />
        <select value={sourceFilter} onChange={e => setSourceFilter(e.target.value)}>
          <option value="">All sources</option>
          <option value="manual">Manual</option>
          <option value="bank_import">Bank import</option>
          <option value="expense">Expense</option>
          <option value="payment">Payment</option>
          <option value="reversal">Reversal</option>
        </select>
        <button className="btn btn-primary" onClick={openNew}>+ New Journal Entry</button>
      </div>
      <div style={{ display: 'flex', gap: 6, marginBottom: 14, marginTop: -8 }}>
        {[['today', 'Today'], ['this_month', 'This month'], ['last_month', 'Last month'], ['this_fy', 'This FY'], ['', 'Clear dates']].map(([id, label]) => (
          <button key={id || 'clear'} className="btn btn-ghost btn-sm" onClick={() => applyPreset(id)}>{label}</button>
        ))}
      </div>
      <div className="table-wrap">
        <div className="table-toolbar">
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 12 }}>
            <h3>{filtered.length} {filtered.length === 1 ? 'entry' : 'entries'}</h3>
            <span className="mono" style={{ fontSize: 11.5, color: 'var(--text3)' }}>Total value {fmt(filteredTotal)}</span>
            {selected.size > 0 && (
              <span className="mono" style={{ fontSize: 11.5, color: 'var(--amber)' }}>{selected.size} selected</span>
            )}
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            {selected.size > 0 && (
              <button className="btn btn-danger btn-sm" onClick={bulkDelete}>Delete Selected ({selected.size})</button>
            )}
            <button className="btn btn-ghost btn-sm" onClick={() => setShowCleanup(true)} title="Delete manual journal vouchers in bulk, keeping the ones tied to invoices or bills">🧹 Clean up manual JVs</button>
            <button className="btn btn-ghost btn-sm" onClick={exportSummaryCSV} disabled={!filtered.length} title="One row per journal entry">↓ CSV (summary)</button>
            <button className="btn btn-ghost btn-sm" onClick={exportDetailCSV} disabled={!filtered.length} title="One row per ledger line — full audit detail">↓ CSV (all lines)</button>
          </div>
        </div>
        <table>
          <thead><tr>
            <th style={{ width: 30 }}>
              <input type="checkbox"
                checked={filtered.length > 0 && filtered.every(j => selected.has(j.id))}
                ref={el => { if (el) el.indeterminate = selected.size > 0 && !filtered.every(j => selected.has(j.id)); }}
                onChange={toggleSelectAllFiltered} />
            </th>
            <th>Date</th><th>Reference</th><th>Source</th><th>Description</th><th className="r">Debit</th><th className="r">Credit</th><th>Actions</th>
          </tr></thead>
          <tbody>
            {filtered.slice(0, limit).map(j => {
              const lines = linesByJournal[j.id] || [];
              const totalDr = lines.filter(l => l.type === 'debit').reduce((s, l) => s + Number(l.amount), 0);
              const totalCr = lines.filter(l => l.type === 'credit').reduce((s, l) => s + Number(l.amount), 0);
              const expanded = expandedId === j.id;
              const showLines = expanded ? lines : lines.slice(0, 2);
              const src = j.source || 'manual';
              const reversalOf = j.source === 'reversal' && j.source_id ? byId[j.source_id] : null;
              const reversedBy = reversalByOriginal[j.id];
              return (
                <tr key={j.id} style={selected.has(j.id) ? { background: 'rgba(251,191,36,0.06)' } : undefined}>
                  <td><input type="checkbox" checked={selected.has(j.id)} onChange={() => toggleSelected(j.id)} /></td>
                  <td className="mono" style={{ fontSize: 11 }}>{fmtDate(j.entry_date)}</td>
                  <td className="mono" style={{ color: 'var(--accent)', fontSize: 11 }}>{j.reference || '—'}</td>
                  <td><span className={`badge badge-${src}`}>{SOURCE_LABEL[src] || src}</span></td>
                  <td style={{ maxWidth: 320 }}>
                    <div style={{ fontWeight: 500, fontSize: 12.5 }}>{j.description}</div>
                    {reversalOf && (
                      <div className="tag" style={{ color: 'var(--purple)', borderColor: '#201848', marginTop: 3, display: 'inline-block' }}>↩ reverses {reversalOf.reference || 'entry'}</div>
                    )}
                    {reversedBy && (
                      <div className="tag" style={{ color: 'var(--amber)', borderColor: '#3a2e00', marginTop: 3, display: 'inline-block' }}>⚠ reversed by {reversedBy.reference || 'entry'}</div>
                    )}
                    {showLines.map((l, i) => (
                      <div key={i} style={{ fontSize: 10.5, color: 'var(--text3)', fontFamily: 'var(--mono)' }}>{l.type === 'debit' ? 'Dr' : '  Cr'} {acctName(l.account_id)}</div>
                    ))}
                    {lines.length > 2 && (
                      <button className="btn btn-ghost btn-sm" style={{ padding: '1px 6px', marginTop: 3, fontSize: 10 }} onClick={() => setExpandedId(expanded ? null : j.id)}>
                        {expanded ? 'Show less' : `+${lines.length - 2} more…`}
                      </button>
                    )}
                  </td>
                  <td className="r mono dr">{fmt(totalDr)}</td>
                  <td className="r mono cr">{fmt(totalCr)}</td>
                  <td>
                    <div style={{ display: 'flex', gap: 4 }}>
                      <button className="btn btn-ghost btn-sm" onClick={() => openEdit(j)}>Edit</button>
                      <button className="btn btn-ghost btn-sm" onClick={() => openDuplicate(j)}>Copy</button>
                      {!reversedBy && <button className="btn btn-ghost btn-sm" onClick={() => openReverse(j)} title="Post a mirror entry that cancels this one out">Reverse</button>}
                      <button className="btn btn-danger btn-sm" onClick={() => del(j.id)}>Del</button>
                    </div>
                  </td>
                </tr>
              );
            })}
            {filtered.length === 0 && <tr><td colSpan={8}><EmptyState icon="📋" message="No journal entries" sub={bizFiltered.length ? 'No entries match your filters' : 'Post manual double-entry transactions here'} /></td></tr>}
            {filtered.length > limit && (
              <tr><td colSpan={8} style={{ textAlign: 'center', padding: 12 }}>
                <button className="btn btn-ghost btn-sm" onClick={() => setLimit(l => l + JV_PAGE * 2)}>Show more ({filtered.length - limit} older entr{filtered.length - limit === 1 ? 'y' : 'ies'})</button>
              </td></tr>
            )}
          </tbody>
        </table>
      </div>
      {showCleanup && (
        <ManualCleanupModal onClose={() => setShowCleanup(false)} reload={reload} activeBiz={activeBiz}
          journalEntries={journalEntries} journalLines={journalLines} accounts={accounts}
          invoices={invoices} bankTransactions={bankTransactions} bankAccounts={bankAccounts} />
      )}
      {showModal && (
        <JournalModal
          onClose={() => setShowModal(false)}
          onSave={handleSave}
          accounts={accounts}
          businesses={businesses}
          activeBiz={activeBiz}
          mode={modalMode}
          existing={modalEntry}
          allEntries={bizFiltered}
          journalLines={journalLines}
        />
      )}
    </>
  );
}

function JournalModal({ onClose, onSave, accounts, businesses, activeBiz, mode = 'new', existing, allEntries = [], journalLines = [] }) {
  const isEdit = mode === 'edit';
  const isReverse = mode === 'reverse';
  const srcEntry = existing?.entry;
  const srcLines = existing?.lines || [];

  const [f, setF] = useState({
    business_id: srcEntry?.business_id || activeBiz || businesses[0]?.id || '',
    entry_date: isEdit && srcEntry ? srcEntry.entry_date : today(),
    reference: isEdit ? (srcEntry?.reference || '') : (isReverse && srcEntry ? `Reversal of ${srcEntry.reference || ''}`.trim() : ''),
    description: isReverse && srcEntry ? `Reversal — ${srcEntry.description || ''}` : (srcEntry?.description || ''),
    narration: srcEntry?.narration || '',
  });
  const [lines, setLines] = useState(
    srcLines.length
      ? srcLines.map(l => ({ account_id: l.account_id, type: isReverse ? (l.type === 'debit' ? 'credit' : 'debit') : l.type, amount: String(l.amount), narration: l.narration || '' }))
      : [
          { account_id: '', type: 'debit', amount: '', narration: '' },
          { account_id: '', type: 'credit', amount: '', narration: '' },
        ]
  );
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [dupConfirmed, setDupConfirmed] = useState(false);
  const lineRefs = useRef([]);

  const filtAccs = accounts.filter(a => a.business_id === f.business_id);
  const totalDr = lines.filter(l => l.type === 'debit').reduce((s, l) => s + (Number(l.amount) || 0), 0);
  const totalCr = lines.filter(l => l.type === 'credit').reduce((s, l) => s + (Number(l.amount) || 0), 0);
  const balanced = totalDr > 0 && Math.abs(totalDr - totalCr) < 0.01;

  useEffect(() => { setDupConfirmed(false); }, [f.entry_date, f.description, f.business_id, totalDr]);

  function updLine(idx, field, val) { setLines(prev => prev.map((l, i) => i !== idx ? l : { ...l, [field]: val })); }

  function addLine() {
    setLines(p => [...p, { account_id: '', type: totalDr > totalCr ? 'credit' : 'debit', amount: '', narration: '' }]);
  }

  // Auto-balance: if exactly one line (with an account chosen) is missing an
  // amount, figure out what it needs to be for the entry to balance, and
  // fill it in automatically once the user tabs/clicks away from that field.
  function impliedAmount(idx) {
    const line = lines[idx];
    if (!line.account_id || line.amount !== '') return null;
    const emptyCount = lines.filter(l => l.account_id && l.amount === '').length;
    if (emptyCount !== 1) return null;
    const need = line.type === 'debit' ? (totalCr - totalDr) : (totalDr - totalCr);
    return need > 0.004 ? need : null;
  }

  const dupWarning = useMemo(() => {
    if (isEdit || !balanced) return null;
    return findDuplicateJournalEntry(
      { business_id: f.business_id, entry_date: f.entry_date, description: f.description, totalAmount: totalDr },
      allEntries,
      journalLines,
    );
  }, [f, totalDr, allEntries, journalLines, isEdit, balanced]);

  async function save() {
    if (!f.description.trim()) { setErr('Enter a description'); return; }
    if (!balanced) { setErr(`Not balanced — Dr: ${fmt(totalDr)}, Cr: ${fmt(totalCr)}`); return; }
    const validLines = lines.filter(l => l.account_id && Number(l.amount) > 0);
    if (validLines.length < 2) { setErr('Need at least one debit and one credit line'); return; }
    if (dupWarning && !dupConfirmed) {
      setErr(`An entry on ${dupWarning.entry_date} for ₹${jeAmount(dupWarning, journalLines).toFixed(2)} already exists (ref: ${dupWarning.reference || '—'}, "${dupWarning.description || ''}"). Click "Post Entry" again to save anyway.`);
      setDupConfirmed(true);
      return;
    }
    setErr(''); setBusy(true);
    try {
      const entryPayload = isReverse && srcEntry ? { ...f, source: 'reversal', source_id: srcEntry.id } : f;
      await onSave(entryPayload, validLines.map(l => ({ ...l, amount: Number(l.amount) })), isEdit ? srcEntry.id : undefined);
      onClose();
    } catch (e) { setErr(e.message); }
    setBusy(false);
  }

  function onModalKeyDown(e) {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); save(); }
  }

  function onNarrationKeyDown(e, idx) {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (idx === lines.length - 1) {
      addLine();
      setTimeout(() => lineRefs.current[idx + 1]?.focus(), 20);
    } else {
      lineRefs.current[idx + 1]?.focus();
    }
  }

  return (
    <ModalShell title={isEdit ? 'Edit Journal Entry' : mode === 'duplicate' ? 'Duplicate Journal Entry' : isReverse ? 'Reverse Journal Entry' : 'New Journal Entry'} onClose={onClose} size="modal-lg"
      foot={<>
        <div style={{ flex: 1, fontFamily: 'var(--mono)', fontSize: 12, color: balanced ? 'var(--green)' : 'var(--red)' }}>
          {balanced ? '✓ Balanced' : `⚠ Dr ${fmt(totalDr)} ≠ Cr ${fmt(totalCr)}`}
        </div>
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" onClick={save} disabled={busy || !balanced}>{busy ? 'Posting…' : isEdit ? 'Save Changes' : isReverse ? 'Post Reversal' : 'Post Entry'}</button>
      </>}>
      <div onKeyDown={onModalKeyDown}>
        <div className="form-row cols-3">
          {businesses.length > 1 && <FG label="Business"><select value={f.business_id} onChange={e => setF(x => ({ ...x, business_id: e.target.value }))}>{businesses.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}</select></FG>}
          <FG label="Date"><input type="date" value={f.entry_date} onChange={e => setF(x => ({ ...x, entry_date: e.target.value }))} /></FG>
          <FG label="Reference / Voucher No."><input value={f.reference} onChange={e => setF(x => ({ ...x, reference: e.target.value }))} placeholder="JV-001" /></FG>
        </div>
        <div className="form-row">
          <FG label="Description *"><input value={f.description} onChange={e => setF(x => ({ ...x, description: e.target.value }))} placeholder="e.g. Paid rent for March" /></FG>
        </div>

        <div className="section-title">Ledger Lines</div>
        <div style={{ display: 'grid', gridTemplateColumns: '2fr 80px 120px 1fr 28px', gap: 5, fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: '.05em', paddingBottom: 5, borderBottom: '1px solid var(--border)', marginBottom: 6 }}>
          <span>Account</span><span>Dr / Cr</span><span>Amount</span><span>Narration</span><span></span>
        </div>
        {lines.map((l, idx) => {
          const implied = impliedAmount(idx);
          return (
            <div key={idx} style={{ display: 'grid', gridTemplateColumns: '2fr 80px 120px 1fr 28px', gap: 5, marginBottom: 6, alignItems: 'center' }}>
              <AccountSelect accounts={filtAccs} value={l.account_id} onChange={id => updLine(idx, 'account_id', id)} />
              <select value={l.type} onChange={e => updLine(idx, 'type', e.target.value)} style={{ background: 'var(--bg3)', border: '1px solid var(--border2)', color: l.type === 'debit' ? 'var(--red)' : 'var(--green)', borderRadius: 'var(--r)', padding: '6px 7px', fontFamily: 'var(--mono)', fontSize: 12, outline: 'none' }}>
                <option value="debit">Dr</option>
                <option value="credit">Cr</option>
              </select>
              <input
                type="number" min="0" value={l.amount}
                onChange={e => updLine(idx, 'amount', e.target.value)}
                onBlur={() => { if (implied != null) updLine(idx, 'amount', implied.toFixed(2)); }}
                placeholder={implied != null ? `auto ${fmt(implied)}` : '0.00'}
                style={{ background: 'var(--bg3)', border: '1px solid var(--border2)', color: 'var(--text)', borderRadius: 'var(--r)', padding: '6px 7px', fontSize: 12, fontFamily: 'var(--mono)', outline: 'none', width: '100%' }}
              />
              <input
                ref={el => lineRefs.current[idx] = el}
                value={l.narration}
                onChange={e => updLine(idx, 'narration', e.target.value)}
                onKeyDown={e => onNarrationKeyDown(e, idx)}
                placeholder="Narration · Enter for next line"
                style={{ background: 'var(--bg3)', border: '1px solid var(--border2)', color: 'var(--text)', borderRadius: 'var(--r)', padding: '6px 7px', fontSize: 12, outline: 'none', width: '100%' }}
              />
              {lines.length > 2 ? <button className="remove-btn" onClick={() => setLines(p => p.filter((_, i) => i !== idx))}>×</button> : <div />}
            </div>
          );
        })}
        <button className="btn btn-ghost btn-sm" style={{ marginTop: 4 }} onClick={() => addLine()}>+ Add line</button>
        {err && <p className="err-msg" style={{ marginTop: 8 }}>{err}</p>}
        <p style={{ fontSize: 10, color: 'var(--text4)', fontFamily: 'var(--mono)', marginTop: 10 }}>Tip: press Enter in a narration field to add the next line · ⌘/Ctrl+Enter to post</p>
      </div>
    </ModalShell>
  );
}

// ─── TRIAL BALANCE ────────────────────────────────────────────────────────────
export function TrialBalanceView({ accounts, journalLines, journalEntries, invoices, payments, expenses, creditNotes, businesses, activeBiz }) {
  const filtered = activeBiz ? accounts.filter(a => a.business_id === activeBiz) : accounts;

  // Build account balances from journal lines
  const accBalances = {};
  filtered.forEach(a => { accBalances[a.id] = { dr: 0, cr: 0 }; });

  // A Set: .includes() on an array made this O(lines × entries) and slow on real data.
  const relevantJournals = new Set(activeBiz
    ? journalEntries.filter(j => j.business_id === activeBiz).map(j => j.id)
    : journalEntries.map(j => j.id));

  (journalLines || []).forEach(l => {
    if (!relevantJournals.has(l.journal_id)) return;
    if (!accBalances[l.account_id]) return;
    if (l.type === 'debit') accBalances[l.account_id].dr += Number(l.amount);
    else accBalances[l.account_id].cr += Number(l.amount);
  });

  const rows = filtered.map(a => {
    const b = accBalances[a.id] || { dr: 0, cr: 0 };
    const net = b.dr - b.cr;
    // Closing balance just goes on whichever side has the bigger raw total —
    // this is a universal trial-balance rule and doesn't need to branch on
    // the account's "normal" side. The previous version tried to special-case
    // debit-normal vs credit-normal accounts and ended up computing the exact
    // same (wrong) formula for both Dr and Cr columns on credit-normal
    // accounts — which is why an account like a loan could show the same
    // number in both columns, and an account with an "abnormal" balance
    // (e.g. a liability sitting at a debit balance) would show blank in both.
    const closingDr = net > 0 ? net : 0;
    const closingCr = net < 0 ? -net : 0;
    return { ...a, totalDr: b.dr, totalCr: b.cr, closingDr, closingCr };
  }).filter(r => r.totalDr > 0 || r.totalCr > 0);

  const sumDr = rows.reduce((s, r) => s + r.totalDr, 0);
  const sumCr = rows.reduce((s, r) => s + r.totalCr, 0);
  const closDr = rows.reduce((s, r) => s + r.closingDr, 0);
  const closCr = rows.reduce((s, r) => s + r.closingCr, 0);
  const isBalanced = Math.abs(sumDr - sumCr) < 0.01;

  if (rows.length === 0) return <EmptyState icon="⚖️" message="No journal entries yet" sub="Post journal entries to see the Trial Balance" />;

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <span style={{ fontSize: 12, color: 'var(--text3)', fontFamily: 'var(--mono)' }}>Cumulative · all dates</span>
        <span style={{ fontSize: 12, fontFamily: 'var(--mono)', color: isBalanced ? 'var(--green)' : 'var(--red)' }}>
          {isBalanced ? '✓ Balanced' : `⚠ Out by ${fmt(Math.abs(sumDr - sumCr))} — check Journal Health`}
        </span>
      </div>
      <div className="table-wrap">
        <table>
          <thead><tr>
            <th>Group</th><th>Code</th><th>Account</th>
            <th className="r">Total Debit</th><th className="r">Total Credit</th>
            <th className="r">Closing Dr</th><th className="r">Closing Cr</th>
          </tr></thead>
          <tbody>
            {['asset', 'liability', 'equity', 'income', 'expense'].map(grp => {
              const grpRows = rows.filter(r => r.group === grp);
              if (!grpRows.length) return null;
              return grpRows.map((r, i) => (
                <tr key={r.id}>
                  {i === 0 && <td rowSpan={grpRows.length} style={{ verticalAlign: 'top', paddingTop: 14 }}><Badge status={grp} /></td>}
                  <td className="mono" style={{ fontSize: 11, color: 'var(--accent)' }}>{r.code}</td>
                  <td style={{ fontWeight: 500 }}>{r.name}</td>
                  <td className="r mono dr" style={{ fontSize: 11 }}>{r.totalDr > 0 ? fmt(r.totalDr) : '—'}</td>
                  <td className="r mono cr" style={{ fontSize: 11 }}>{r.totalCr > 0 ? fmt(r.totalCr) : '—'}</td>
                  <td className="r mono" style={{ fontSize: 11, color: 'var(--text)' }}>{r.closingDr > 0.01 ? fmt(r.closingDr) : '—'}</td>
                  <td className="r mono" style={{ fontSize: 11, color: 'var(--text)' }}>{r.closingCr > 0.01 ? fmt(r.closingCr) : '—'}</td>
                </tr>
              ));
            })}
          </tbody>
          <tfoot>
            <tr style={{ fontWeight: 700, borderTop: '2px solid var(--border2)', background: 'var(--bg3)' }}>
              <td colSpan={3} style={{ padding: '10px 16px', fontFamily: 'var(--mono)', fontSize: 12 }}>TOTAL</td>
              <td className="r mono" style={{ padding: '10px 16px', color: 'var(--red)' }}>{fmt(sumDr)}</td>
              <td className="r mono" style={{ padding: '10px 16px', color: 'var(--green)' }}>{fmt(sumCr)}</td>
              <td className="r mono" style={{ padding: '10px 16px' }}>{fmt(closDr)}</td>
              <td className="r mono" style={{ padding: '10px 16px' }}>{fmt(closCr)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}

// ─── GENERAL LEDGER ───────────────────────────────────────────────────────────
// The piece that sits between Journal View (everything, mixed together) and
// Trial Balance (final numbers only, no history): pick one account and see
// every line posted to it, in date order, with a running balance. No new
// data — same journalLines/journalEntries/accounts already loaded elsewhere.
export function GeneralLedgerView({ accounts, journalLines, journalEntries, businesses, activeBiz }) {
  const [accountId, setAccountId] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');

  const filtAccs = (activeBiz ? accounts.filter(a => a.business_id === activeBiz) : accounts)
    .slice().sort((a, b) => (a.code || '').localeCompare(b.code || ''));

  // If the account picked no longer belongs to the active business (business
  // switched), treat it as unselected rather than silently showing stale data.
  const account = filtAccs.find(a => a.id === accountId);

  const bizJournals = activeBiz ? journalEntries.filter(j => j.business_id === activeBiz) : journalEntries;
  const journalById = {};
  bizJournals.forEach(j => { journalById[j.id] = j; });

  const acctLines = account
    ? (journalLines || [])
        .filter(l => l.account_id === account.id && journalById[l.journal_id])
        .map(l => ({ ...l, entry: journalById[l.journal_id] }))
        .sort((a, b) => {
          const dcmp = (a.entry.entry_date || '').localeCompare(b.entry.entry_date || '');
          if (dcmp !== 0) return dcmp;
          return (a.entry.created_at || '').localeCompare(b.entry.created_at || '');
        })
    : [];

  // Opening balance = net of everything before the "from" date, so the
  // running balance in the visible window is still correct even when
  // scoped to a shorter period.
  let opening = 0;
  acctLines.forEach(l => {
    if (dateFrom && l.entry.entry_date < dateFrom) {
      opening += l.type === 'debit' ? Number(l.amount) : -Number(l.amount);
    }
  });

  let running = opening;
  const rows = acctLines
    .filter(l => {
      if (dateFrom && l.entry.entry_date < dateFrom) return false;
      if (dateTo && l.entry.entry_date > dateTo) return false;
      return true;
    })
    .map(l => {
      running += l.type === 'debit' ? Number(l.amount) : -Number(l.amount);
      return { ...l, balance: running };
    });

  const totalDr = rows.reduce((s, r) => s + (r.type === 'debit' ? Number(r.amount) : 0), 0);
  const totalCr = rows.reduce((s, r) => s + (r.type === 'credit' ? Number(r.amount) : 0), 0);
  const closing = rows.length ? rows[rows.length - 1].balance : opening;

  function balLabel(v) {
    return `${fmt(Math.abs(v))} ${v >= 0 ? 'Dr' : 'Cr'}`;
  }

  function applyPreset(preset) {
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    if (preset === 'this_month') { setDateFrom(iso(new Date(now.getFullYear(), now.getMonth(), 1))); setDateTo(iso(now)); }
    else if (preset === 'last_month') { setDateFrom(iso(new Date(now.getFullYear(), now.getMonth() - 1, 1))); setDateTo(iso(new Date(now.getFullYear(), now.getMonth(), 0))); }
    else if (preset === 'this_fy') {
      const fyStartYear = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
      setDateFrom(iso(new Date(fyStartYear, 3, 1))); setDateTo(iso(now));
    }
    else { setDateFrom(''); setDateTo(''); }
  }

  function toCSV(headers, csvRows) {
    return [headers.join(','), ...csvRows.map(r => r.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','))].join('\n');
  }

  function exportCSV() {
    if (!account) return;
    const csvRows = [['', 'Opening Balance', '', '', '', opening.toFixed(2)]];
    rows.forEach(r => {
      csvRows.push([
        r.entry.entry_date, r.entry.reference || '', r.narration || r.entry.description || '',
        r.type === 'debit' ? Number(r.amount).toFixed(2) : '', r.type === 'credit' ? Number(r.amount).toFixed(2) : '',
        r.balance.toFixed(2),
      ]);
    });
    const csv = toCSV(['Date', 'Reference', 'Description', 'Debit', 'Credit', 'Balance'], csvRows);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' }));
    a.download = `ledger_${account.code || account.name}_${today()}.csv`;
    a.click();
  }

  return (
    <div>
      <div className="filter-bar">
        <div style={{ minWidth: 260 }}>
          <AccountSelect accounts={filtAccs} value={accountId} onChange={setAccountId} placeholder="Search account…" />
        </div>
        <input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} style={{ maxWidth: 145 }} title="From date" />
        <input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} style={{ maxWidth: 145 }} title="To date" />
        <button className="btn btn-ghost btn-sm" onClick={exportCSV} disabled={!account}>↓ CSV</button>
      </div>
      <div style={{ display: 'flex', gap: 6, marginBottom: 14, marginTop: -8 }}>
        {[['this_month', 'This month'], ['last_month', 'Last month'], ['this_fy', 'This FY'], ['', 'Clear dates']].map(([id, label]) => (
          <button key={id || 'clear'} className="btn btn-ghost btn-sm" onClick={() => applyPreset(id)}>{label}</button>
        ))}
      </div>

      {!account && <EmptyState icon="📖" message="Pick an account" sub="Search for an account above to see its ledger — every line posted to it, in date order, with a running balance." />}

      {account && rows.length === 0 && opening === 0 && (
        <EmptyState icon="📖" message="No transactions in this period" sub={`${account.name} has no journal lines${dateFrom || dateTo ? ' in this date range' : ' yet'}.`} />
      )}

      {account && (rows.length > 0 || opening !== 0) && (
        <>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
            <span style={{ fontSize: 12, color: 'var(--text3)', fontFamily: 'var(--mono)' }}>
              <span className="mono" style={{ color: 'var(--accent)' }}>{account.code}</span> · {account.name} <Badge status={account.group} />
            </span>
            <span style={{ fontSize: 12, fontFamily: 'var(--mono)', color: 'var(--text2)' }}>Closing: {balLabel(closing)}</span>
          </div>
          <div className="table-wrap">
            <table>
              <thead><tr>
                <th>Date</th><th>Reference</th><th>Description</th>
                <th className="r">Debit</th><th className="r">Credit</th><th className="r">Balance</th>
              </tr></thead>
              <tbody>
                <tr>
                  <td colSpan={5} style={{ fontStyle: 'italic', color: 'var(--text3)', fontSize: 11.5 }}>Opening Balance</td>
                  <td className="r mono" style={{ fontSize: 11 }}>{balLabel(opening)}</td>
                </tr>
                {rows.map((r, i) => (
                  <tr key={r.id || i}>
                    <td className="mono" style={{ fontSize: 11 }}>{fmtDate(r.entry.entry_date)}</td>
                    <td className="mono" style={{ color: 'var(--accent)', fontSize: 11 }}>{r.entry.reference || '—'}</td>
                    <td style={{ fontSize: 12.5 }}>{r.narration || r.entry.description || '—'}</td>
                    <td className="r mono dr" style={{ fontSize: 11 }}>{r.type === 'debit' ? fmt(Number(r.amount)) : '—'}</td>
                    <td className="r mono cr" style={{ fontSize: 11 }}>{r.type === 'credit' ? fmt(Number(r.amount)) : '—'}</td>
                    <td className="r mono" style={{ fontSize: 11, color: 'var(--text)' }}>{balLabel(r.balance)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr style={{ fontWeight: 700, borderTop: '2px solid var(--border2)', background: 'var(--bg3)' }}>
                  <td colSpan={3} style={{ padding: '10px 16px', fontFamily: 'var(--mono)', fontSize: 12 }}>PERIOD TOTAL</td>
                  <td className="r mono" style={{ padding: '10px 16px', color: 'var(--red)' }}>{fmt(totalDr)}</td>
                  <td className="r mono" style={{ padding: '10px 16px', color: 'var(--green)' }}>{fmt(totalCr)}</td>
                  <td className="r mono" style={{ padding: '10px 16px' }}>{balLabel(closing)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

// ─── BALANCE SHEET ────────────────────────────────────────────────────────────
export function BalanceSheetView({ accounts, journalLines, journalEntries, invoices, payments, expenses, businesses, activeBiz }) {
  const bizAccounts = activeBiz ? accounts.filter(a => a.business_id === activeBiz) : accounts;
  // Net Dr − Cr per account, computed once (was re-scanning every journal line
  // for every account, with an array .includes() inside — very slow on real data).
  const balances = useMemo(() => {
    const relevant = new Set(activeBiz ? journalEntries.filter(j => j.business_id === activeBiz).map(j => j.id) : journalEntries.map(j => j.id));
    const m = {};
    (journalLines || []).forEach(l => {
      if (!relevant.has(l.journal_id)) return;
      m[l.account_id] = (m[l.account_id] || 0) + (l.type === 'debit' ? 1 : -1) * Number(l.amount || 0);
    });
    return m;
  }, [journalLines, journalEntries, activeBiz]);
  const getBalance = accountId => balances[accountId] || 0;

  // An account only ever gets excluded from the Balance Sheet if it's
  // explicitly filed under a DIFFERENT recognized sub-group (e.g. "Fixed
  // Assets" accounts don't show up under "Current Assets"). An account with
  // a blank/unset sub_group — very possible if it was created quickly mid-
  // transaction via "+ Add Account" without filling that dropdown in —
  // defaults into the Current bucket instead of silently disappearing from
  // every total. This is what was causing accounts like a loan to count
  // toward nothing at all, while Trial Balance (which doesn't do this
  // filtering) still included it — hence Trial Balance showing balanced
  // while Balance Sheet didn't.
  // "Investments" (offered in the Add Account form) is shown with Fixed Assets as
  // non-current; any sub-group the sheet doesn't know falls into Current rather
  // than vanishing from the totals.
  const KNOWN_SUB = ['Current Assets', 'Fixed Assets', 'Investments', 'Current Liabilities', 'Long-term Liabilities'];
  function inSubGroup(a, targetSubGroup) {
    if (a.sub_group === targetSubGroup) return true;
    if (targetSubGroup === 'Fixed Assets' && a.sub_group === 'Investments') return true;
    const isCurrentBucket = targetSubGroup === 'Current Assets' || targetSubGroup === 'Current Liabilities';
    return isCurrentBucket && (!a.sub_group || !KNOWN_SUB.includes(a.sub_group));
  }

  function groupTotal(grp, subGrp) {
    return bizAccounts
      .filter(a => a.group === grp && (!subGrp || inSubGroup(a, subGrp)))
      .reduce((s, a) => {
        const bal = getBalance(a.id);
        return s + (grp === 'asset' || grp === 'expense' ? bal : -bal);
      }, 0);
  }

  // Assets
  const currentAssets = groupTotal('asset', 'Current Assets');
  const fixedAssets = groupTotal('asset', 'Fixed Assets');
  const totalAssets = currentAssets + fixedAssets;

  // Liabilities
  const currentLiab = groupTotal('liability', 'Current Liabilities');
  const longTermLiab = groupTotal('liability', 'Long-term Liabilities');
  const totalLiab = currentLiab + longTermLiab;

  // Equity
  const equity = groupTotal('equity'); // every equity account — the section below lists them all, whatever their sub-group
  // Net income: use ALL accounts to avoid missing income/expense due to business_id mismatch
  const income = bizAccounts.filter(a => a.group === 'income').reduce((s, a) => s - getBalance(a.id), 0);
  const expAmt = bizAccounts.filter(a => a.group === 'expense').reduce((s, a) => s + getBalance(a.id), 0);
  const netIncome = income - expAmt;
  const totalEquity = equity + netIncome;
  const totalLiabEquity = totalLiab + totalEquity;

  const isBalanced = Math.abs(totalAssets - totalLiabEquity) < 0.01;

  function AccSection({ title, accs, grp, color }) {
    if (!accs || !accs.length) return null;
    return (
      <div style={{ marginBottom: 8 }}>
        <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: '.06em', paddingBottom: 4, marginBottom: 4, borderBottom: '1px solid var(--border)' }}>{title}</div>
        {accs.map(a => {
          const bal = getBalance(a.id);
          const display = grp === 'asset' || grp === 'expense' ? bal : -bal;
          if (Math.abs(display) < 0.01) return null;
          return (
            <div key={a.id} className="ledger-row">
              <span style={{ color: 'var(--text2)', fontSize: 12.5 }}>{a.name}</span>
              <span style={{ fontFamily: 'var(--mono)', fontSize: 12, color: display < 0 ? 'var(--amber)' : color }} title={display < 0 ? 'Balance is on the opposite side to normal for this account' : undefined}>{display < 0 ? '−' : ''}{fmt(Math.abs(display))}</span>
            </div>
          );
        })}
      </div>
    );
  }

  if (bizAccounts.length === 0) return <EmptyState icon="📊" message="No accounts configured" sub='Go to "Chart of Accounts" and click "Seed Default Accounts"' />;

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
        <span style={{ fontSize: 12, color: 'var(--text3)', fontFamily: 'var(--mono)' }}>Balance Sheet · As at today</span>
        <span style={{ fontSize: 12, fontFamily: 'var(--mono)', color: isBalanced ? 'var(--green)' : 'var(--red)' }}>
          {isBalanced ? '✓ Assets = Liabilities + Equity' : `⚠ Difference: ${fmt(Math.abs(totalAssets - totalLiabEquity))}`}
        </span>
      </div>

      <div className="two-col">
        {/* LEFT — Assets */}
        <div>
          <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 10, color: 'var(--blue)' }}>ASSETS</div>
          <div className="card" style={{ marginBottom: 12 }}>
            <div className="card-head">Current Assets</div>
            <AccSection accs={bizAccounts.filter(a => a.group === 'asset' && inSubGroup(a, 'Current Assets'))} grp="asset" color="var(--blue)" />
            <div className="ledger-row total"><span>Total Current Assets</span><span style={{ fontFamily: 'var(--mono)', color: 'var(--blue)' }}>{fmt(currentAssets)}</span></div>
          </div>
          <div className="card" style={{ marginBottom: 12 }}>
            <div className="card-head">Fixed Assets & Investments</div>
            <AccSection accs={bizAccounts.filter(a => a.group === 'asset' && inSubGroup(a, 'Fixed Assets'))} grp="asset" color="var(--blue)" />
            <div className="ledger-row total"><span>Total Non-current Assets</span><span style={{ fontFamily: 'var(--mono)', color: 'var(--blue)' }}>{fmt(fixedAssets)}</span></div>
          </div>
          <div className="card" style={{ background: 'var(--bg3)', border: '1px solid var(--border2)' }}>
            <div className="ledger-row total" style={{ margin: 0, padding: 0 }}>
              <span style={{ fontSize: 14, fontWeight: 700 }}>TOTAL ASSETS</span>
              <span style={{ fontFamily: 'var(--mono)', fontSize: 15, fontWeight: 700, color: 'var(--blue)' }}>{fmt(totalAssets)}</span>
            </div>
          </div>
        </div>

        {/* RIGHT — Liabilities + Equity */}
        <div>
          <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 10, color: 'var(--red)' }}>LIABILITIES & EQUITY</div>
          <div className="card" style={{ marginBottom: 12 }}>
            <div className="card-head">Current Liabilities</div>
            <AccSection accs={bizAccounts.filter(a => a.group === 'liability' && inSubGroup(a, 'Current Liabilities'))} grp="liability" color="var(--red)" />
            <div className="ledger-row total"><span>Total Current Liabilities</span><span style={{ fontFamily: 'var(--mono)', color: 'var(--red)' }}>{fmt(currentLiab)}</span></div>
          </div>
          {/* Long-term liabilities (loans) were in the totals but had no section, so the lines didn't add up. */}
          <div className="card" style={{ marginBottom: 12 }}>
            <div className="card-head">Long-term Liabilities</div>
            <AccSection accs={bizAccounts.filter(a => a.group === 'liability' && a.sub_group === 'Long-term Liabilities')} grp="liability" color="var(--red)" />
            <div className="ledger-row total"><span>Total Long-term Liabilities</span><span style={{ fontFamily: 'var(--mono)', color: 'var(--red)' }}>{fmt(longTermLiab)}</span></div>
          </div>
          <div className="card" style={{ marginBottom: 12 }}>
            <div className="card-head">Equity</div>
            <AccSection accs={bizAccounts.filter(a => a.group === 'equity')} grp="equity" color="var(--purple)" />
            <div className="ledger-row" style={{ borderBottom: '1px solid var(--border)' }}>
              <span style={{ color: 'var(--text2)', fontSize: 12.5 }}>Net Income (this period)</span>
              <span style={{ fontFamily: 'var(--mono)', fontSize: 12, color: netIncome >= 0 ? 'var(--green)' : 'var(--red)' }}>{netIncome >= 0 ? fmt(netIncome) : `-${fmt(-netIncome)}`}</span>
            </div>
            <div className="ledger-row total"><span>Total Equity</span><span style={{ fontFamily: 'var(--mono)', color: 'var(--purple)' }}>{fmt(totalEquity)}</span></div>
          </div>
          <div className="card" style={{ background: 'var(--bg3)', border: '1px solid var(--border2)' }}>
            <div className="ledger-row total" style={{ margin: 0, padding: 0 }}>
              <span style={{ fontSize: 14, fontWeight: 700 }}>TOTAL L + E</span>
              <span style={{ fontFamily: 'var(--mono)', fontSize: 15, fontWeight: 700, color: isBalanced ? 'var(--green)' : 'var(--red)' }}>{fmt(totalLiabEquity)}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── P&L REPORT ───────────────────────────────────────────────────────────────
export function PLView({ accounts = [], journalLines = [], journalEntries = [], invoices = [], expenses = [], payments = [], creditNotes = [], businesses = [], activeBiz }) {
  // Periods are compared as YYYY-MM-DD strings (no time-zone drift). Earlier
  // FYs and a custom range are available too — previously only the current
  // FY/quarter/month could be seen.
  const [period, setPeriod] = useState(`fy:${getFY()}`);
  const [custom, setCustom] = useState({ from: '', to: '' });
  const t = today();
  const range = (() => {
    if (period.startsWith('fy:')) return fyRange(period.slice(3));
    if (period === 'month') return { start: t.slice(0, 8) + '01', end: t };
    if (period === 'quarter') {
      const m = Number(t.slice(5, 7)); const qm = Math.floor((m - 1) / 3) * 3 + 1;
      return { start: `${t.slice(0, 4)}-${String(qm).padStart(2, '0')}-01`, end: t };
    }
    return { start: custom.from || '0000-01-01', end: custom.to || '9999-12-31' };
  })();
  function inPeriod(dateStr) {
    if (!dateStr) return false;
    const d = String(dateStr).slice(0, 10);
    return d >= range.start && d <= range.end;
  }

  const bizList = activeBiz ? businesses.filter(b => b.id === activeBiz) : businesses;

  const paysByInv = {};
  payments.forEach(p => { if (!paysByInv[p.invoice_id]) paysByInv[p.invoice_id] = []; paysByInv[p.invoice_id].push(p); });

  return (
    <div>
      <div style={{ display: 'flex', gap: 8, marginBottom: 20, alignItems: 'center', flexWrap: 'wrap' }}>
        <span style={{ fontSize: 11, color: 'var(--text3)', fontFamily: 'var(--mono)' }}>Period:</span>
        <div className="chip-row">
          {[['month', 'This month'], ['quarter', 'This quarter'], ...recentFYs(3).map(fy => [`fy:${fy}`, `FY ${fy}`]), ['custom', 'Custom']].map(([v, l]) => (
            <button key={v} className={`chip${period === v ? ' active' : ''}`} onClick={() => setPeriod(v)}>{l}</button>
          ))}
        </div>
        {period === 'custom' && <>
          <input type="date" value={custom.from} onChange={e => setCustom(c => ({ ...c, from: e.target.value }))} style={{ padding: '5px 8px', borderRadius: 6, background: 'var(--bg2)', border: '1px solid var(--border2)', color: 'var(--text)', fontSize: 12 }} />
          <span className="hint">to</span>
          <input type="date" value={custom.to} onChange={e => setCustom(c => ({ ...c, to: e.target.value }))} style={{ padding: '5px 8px', borderRadius: 6, background: 'var(--bg2)', border: '1px solid var(--border2)', color: 'var(--text)', fontSize: 12 }} />
        </>}
        <span className="hint" style={{ marginLeft: 'auto' }}>{fmtDate(range.start === '0000-01-01' ? null : range.start)} – {fmtDate(range.end === '9999-12-31' ? null : range.end)}</span>
      </div>

      {bizList.map(biz => {
        // Revenue and expenses now come straight from journal_lines — the
        // exact same source Trial Balance and Balance Sheet use — instead of
        // separately totaling the raw invoices/expenses tables. That's what
        // keeps all three reports in agreement. "Collected" / "Outstanding"
        // below are still cash-flow stats computed from the raw
        // invoices/payments tables — they're not part of the P&L itself,
        // just supplementary context, so they're unaffected by this.
        const bizAccounts = accounts.filter(a => a.business_id === biz.id);
        const relevantJEIds = new Set(
          journalEntries.filter(j => j.business_id === biz.id && inPeriod(j.entry_date)).map(j => j.id)
        );
        const acctTotal = (accountId, side) => (journalLines || [])
          .filter(l => l.account_id === accountId && relevantJEIds.has(l.journal_id) && l.type === side)
          .reduce((s, l) => s + Number(l.amount), 0);

        const incomeAccounts = bizAccounts.filter(a => a.group === 'income');
        const revenue = incomeAccounts.reduce((s, a) => s + (acctTotal(a.id, 'credit') - acctTotal(a.id, 'debit')), 0);

        // GST isn't split out at payment time (a payment posts its full
        // amount to Sales Revenue — see postPaymentJournal), so there's no
        // journal account to read tax collected from. Kept as an invoice-
        // level figure instead, same as before.
        const bi = invoices.filter(i => i.business_id === biz.id && i.type === 'sale'
          && !['draft', 'cancelled', 'proforma'].includes(i.status) && inPeriod(i.issue_date));
        const taxCollected = bi.reduce((s, i) => s + Number(i.tax_amount || 0), 0);

        // "Cost of Goods Sold" only ever gets debited by a purchase-bill
        // payment (see postPaymentJournal) — every other expense-group
        // account is either a direct expense or a bank-import mapping, so
        // splitting on that one account name recreates the old
        // Purchases-vs-Opex split, on the same cash basis as Revenue above.
        // Cost of goods = every "Direct Expenses" account (COGS, Raw Materials, Job
        // Work, Wages…). Purchase bills post to Raw Materials, so keying on the
        // single "Cost of Goods Sold" account showed ₹0 purchases and pushed all
        // material cost into operating expenses, overstating gross profit.
        const isDirect = a => a.sub_group === 'Direct Expenses' || a.name === 'Cost of Goods Sold';
        const directAccts = bizAccounts.filter(a => a.group === 'expense' && isDirect(a));
        const directByAcct = {};
        directAccts.forEach(a => { const amt = acctTotal(a.id, 'debit') - acctTotal(a.id, 'credit'); if (Math.abs(amt) > 0.005) directByAcct[a.name] = amt; });
        const purchases = Object.values(directByAcct).reduce((s, v) => s + v, 0);
        const grossProfit = revenue - purchases;

        const opexAccounts = bizAccounts.filter(a => a.group === 'expense' && !isDirect(a));
        const expByCategory = {};
        opexAccounts.forEach(a => {
          const amt = acctTotal(a.id, 'debit') - acctTotal(a.id, 'credit');
          if (Math.abs(amt) > 0.005) expByCategory[a.name] = amt;
        });
        const totalExp = Object.values(expByCategory).reduce((s, v) => s + v, 0);
        const netProfit = grossProfit - totalExp;

        // All sale invoices including proforma (for cash tracking)
        const allSaleInv = invoices.filter(i => i.business_id === biz.id && i.type === 'sale'
          && !['draft', 'cancelled'].includes(i.status) && inPeriod(i.issue_date));

        // Collections (cash-basis) — include payments against proformas too
        const collected = allSaleInv.reduce((s, i) => s + (paysByInv[i.id] || []).reduce((ps, p) => ps + Number(p.amount), 0), 0);
        const outstanding = allSaleInv.filter(i => i.status !== 'proforma').reduce((s, i) =>
          s + Math.max(0, invoiceDue(i, paysByInv[i.id] || [], creditNotes.filter(c => c.invoice_id === i.id))), 0);
        // With "All businesses" selected, skip businesses with nothing in the period.
        if (!activeBiz && relevantJEIds.size === 0 && allSaleInv.length === 0) return null;

        return (
          <div key={biz.id} style={{ marginBottom: 32 }}>
            <h3 style={{ fontSize: 14, fontWeight: 700, marginBottom: 16, color: 'var(--accent)', fontFamily: 'var(--mono)', letterSpacing: '.04em' }}>
              {biz.name}
            </h3>

            <div className="stats-grid" style={{ gridTemplateColumns: 'repeat(5,1fr)', marginBottom: 20 }}>
              <div className="stat-card green"><div className="stat-label">Revenue</div><div className="stat-val green">{fmt(revenue)}</div><div className="stat-sub">booked on collection — includes GST</div></div>
              <div className="stat-card blue"><div className="stat-label">Collected</div><div className="stat-val blue">{fmt(collected)}</div><div className="stat-sub">cash received</div></div>
              <div className="stat-card amber"><div className="stat-label">Outstanding</div><div className="stat-val amber">{fmt(outstanding)}</div><div className="stat-sub">unpaid, after TDS & CNs</div></div>
              <div className="stat-card red"><div className="stat-label">Total Expenses</div><div className="stat-val red">{fmt(totalExp + purchases)}</div><div className="stat-sub">purchases + opex</div></div>
              <div className={`stat-card ${netProfit >= 0 ? 'green' : 'red'}`}>
                <div className="stat-label">Net Profit</div>
                <div className={`stat-val ${netProfit >= 0 ? 'green' : 'red'}`}>{fmt(Math.abs(netProfit))}</div>
                <div className="stat-sub">{netProfit >= 0 ? 'profit' : 'loss'}</div>
              </div>
            </div>

            <div className="two-col">
              {/* Income side */}
              <div>
                <div className="card" style={{ marginBottom: 12 }}>
                  <div className="card-head" style={{ color: 'var(--green)' }}>Income</div>
                  <div className="ledger-row">
                    <span>Sales Revenue</span>
                    <span style={{ fontFamily: 'var(--mono)', color: 'var(--green)' }}>{fmt(revenue)}</span>
                  </div>
                  <div className="ledger-row" title="From invoices issued in the period. Payments are booked to Sales Revenue in full, so this GST is still inside the revenue figure above.">
                    <span style={{ fontSize: 11, color: 'var(--text3)' }}>GST on invoices (included above)</span>
                    <span style={{ fontFamily: 'var(--mono)', fontSize: 11, color: 'var(--text3)' }}>{fmt(taxCollected)}</span>
                  </div>
                  <div className="ledger-row total">
                    <span>Total Income</span>
                    <span style={{ fontFamily: 'var(--mono)', color: 'var(--green)' }}>{fmt(revenue)}</span>
                  </div>
                </div>

                <div className="card">
                  <div className="card-head" style={{ color: 'var(--red)' }}>Cost of Goods (direct expenses)</div>
                  {Object.entries(directByAcct).sort((a, b) => b[1] - a[1]).map(([name, amt]) => (
                    <div key={name} className="ledger-row">
                      <span>{name}</span>
                      <span style={{ fontFamily: 'var(--mono)', color: 'var(--red)' }}>{fmt(amt)}</span>
                    </div>
                  ))}
                  {!Object.keys(directByAcct).length && <div className="ledger-row" style={{ color: 'var(--text3)' }}>No direct costs this period</div>}
                  <div className="ledger-row total">
                    <span style={{ fontWeight: 700 }}>Gross Profit</span>
                    <span style={{ fontFamily: 'var(--mono)', fontWeight: 700, color: grossProfit >= 0 ? 'var(--green)' : 'var(--red)' }}>
                      {grossProfit < 0 ? '-' : ''}{fmt(Math.abs(grossProfit))}
                    </span>
                  </div>
                </div>
              </div>

              {/* Expenses side */}
              <div>
                <div className="card">
                  <div className="card-head" style={{ color: 'var(--amber)' }}>Operating Expenses</div>
                  {Object.entries(expByCategory).sort((a, b) => b[1] - a[1]).map(([cat, amt]) => (
                    <div key={cat} className="ledger-row">
                      <span style={{ fontSize: 12.5 }}>{cat}</span>
                      <span style={{ fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--amber)' }}>{fmt(amt)}</span>
                    </div>
                  ))}
                  {!Object.keys(expByCategory).length && (
                    <div className="ledger-row" style={{ color: 'var(--text3)' }}>No expenses this period</div>
                  )}
                  <div className="ledger-row total">
                    <span>Total Expenses</span>
                    <span style={{ fontFamily: 'var(--mono)', color: 'var(--amber)' }}>{fmt(totalExp)}</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Net Profit bar */}
            <div style={{
              marginTop: 16, padding: '18px 24px',
              background: 'var(--bg2)', border: `1px solid ${netProfit >= 0 ? 'var(--green2)' : 'var(--red2)'}`,
              borderRadius: 'var(--r2)', display: 'flex', justifyContent: 'space-between', alignItems: 'center',
            }}>
              <div>
                <div style={{ fontSize: 11, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: '.06em', marginBottom: 4 }}>Net Profit / (Loss)</div>
                <div style={{ fontSize: 11, color: 'var(--text3)' }}>
                  Margin: {revenue > 0 ? ((netProfit / revenue) * 100).toFixed(1) : '0'}%
                </div>
              </div>
              <div style={{ fontSize: 28, fontWeight: 800, letterSpacing: '-.5px', color: netProfit >= 0 ? 'var(--green)' : 'var(--red)' }}>
                {netProfit < 0 ? '(' : ''}{fmt(Math.abs(netProfit))}{netProfit < 0 ? ')' : ''}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ─── Clean up manual JVs ──────────────────────────────────────────────────────
// Preview of every manual journal voucher: the ones tied to an invoice/bill (by number or by
// using a customer/supplier account) are kept, the rest are ticked for deletion. Bank rows that
// were booked through a deleted JV are re-booked from the bank import afterwards.
function ManualCleanupModal({ onClose, reload, activeBiz, journalEntries, journalLines, accounts, invoices, bankTransactions, bankAccounts }) {
  const [expensesOnly, setExpensesOnly] = useState(true);
  const plan = useMemo(() => planManualCleanup({ journalEntries, journalLines, accounts, invoices, bankTransactions, bizId: activeBiz || null, expensesOnly }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [expensesOnly]);
  const [ticked, setTicked] = useState(() => new Set(plan.filter(p => !p.keep).map(p => p.entry.id)));
  // switching the option re-sorts the lists, so start the ticks fresh from the new plan
  useEffect(() => { setTicked(new Set(plan.filter(p => !p.keep).map(p => p.entry.id))); }, [plan]);
  const [tab, setTab] = useState('delete');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [result, setResult] = useState(null);

  const chosen = plan.filter(p => ticked.has(p.entry.id));
  const total = chosen.reduce((s, p) => s + p.amount, 0);
  const bankCount = chosen.reduce((s, p) => s + p.bankRows.length, 0);
  const revCount = chosen.reduce((s, p) => s + p.reversals.length, 0);
  const shown = plan.filter(p => tab === 'delete' ? !p.keep : !!p.keep);
  const toggle = id => setTicked(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const allShownTicked = shown.length > 0 && shown.every(p => ticked.has(p.entry.id));
  const toggleShown = () => setTicked(prev => { const n = new Set(prev); shown.forEach(p => allShownTicked ? n.delete(p.entry.id) : n.add(p.entry.id)); return n; });

  async function run() {
    if (!chosen.length) return;
    if (!confirm(`Delete ${chosen.length} manual journal voucher${chosen.length === 1 ? '' : 's'} (${fmt(total)})${revCount ? ` and ${revCount} reversal${revCount === 1 ? '' : 's'} of them` : ''}?\n\n${bankCount ? `${bankCount} bank row${bankCount === 1 ? '' : 's'} booked through them will be re-booked from the bank import.\n\n` : ''}This can't be undone. Download the CSV from Journal Vouchers first if you want a copy.`)) return;
    setBusy(true);
    const failed = []; let deleted = 0;
    for (const [i, p] of chosen.entries()) {
      setProgress(`Deleting ${i + 1} of ${chosen.length}…`);
      try {
        for (const r of p.reversals) await deleteJournal(r.id);
        await deleteJournal(p.entry.id);
        deleted++;
      } catch (e) { failed.push(`${p.entry.reference || p.entry.description}: ${e.message}`); }
    }
    // bank rows whose booking was just deleted get their own entry again
    let rebooked = 0, linked = 0; const unbooked = [];
    const rows = chosen.flatMap(p => p.bankRows);
    for (const [i, t] of rows.entries()) {
      setProgress(`Re-booking bank rows ${i + 1} of ${rows.length}…`);
      try {
        const r = await repostBankTxnJournal({ ...t, matched_journal_id: null }, accounts, bankAccounts);
        if (r?.matched) linked++; else if (r?.journalId) rebooked++; else unbooked.push(t.reference || t.description);
      } catch (e) { unbooked.push(`${t.reference || t.description}: ${e.message}`); }
    }
    setResult({ deleted, failed, rebooked, linked, unbooked });
    setProgress(''); setBusy(false);
    reload();
  }

  if (result) {
    return (
      <ModalShell title="Manual JVs cleaned up" onClose={onClose} foot={<button className="btn btn-primary" onClick={onClose}>Done</button>}>
        <p style={{ fontSize: 13, lineHeight: 1.7 }}>
          ✅ Deleted <b>{result.deleted}</b> manual journal voucher{result.deleted === 1 ? '' : 's'}.<br />
          {(result.rebooked + result.linked + result.unbooked.length) > 0 && <>🏦 Bank rows: {result.rebooked} re-booked from the bank import{result.linked ? `, ${result.linked} linked to another entry for the same money` : ''}.<br /></>}
          {result.unbooked.length > 0 && <span style={{ color: 'var(--amber)' }}>⚠ {result.unbooked.length} bank row{result.unbooked.length === 1 ? '' : 's'} couldn't be booked automatically; Journal Health lists them to re-post: {result.unbooked.slice(0, 5).join(', ')}<br /></span>}
          {result.failed.length > 0 && <span style={{ color: 'var(--red)' }}>✗ {result.failed.length} failed: {result.failed.slice(0, 5).join('; ')}</span>}
        </p>
      </ModalShell>
    );
  }

  return (
    <ModalShell title="🧹 Clean up manual journal vouchers" onClose={() => !busy && onClose()} size="modal-lg"
      foot={<>
        <span style={{ fontSize: 12, color: 'var(--text3)', marginRight: 'auto' }}>{progress || `${chosen.length} ticked · ${fmt(total)}${bankCount ? ` · ${bankCount} bank row${bankCount === 1 ? '' : 's'} to re-book` : ''}`}</span>
        <button className="btn btn-ghost" onClick={onClose} disabled={busy}>Cancel</button>
        <button className="btn btn-danger" onClick={run} disabled={busy || !chosen.length}>{busy ? 'Working…' : `Delete ${chosen.length}`}</button>
      </>}>
      <p style={{ fontSize: 12, color: 'var(--text2)', lineHeight: 1.6, marginTop: 0 }}>
        {plan.length} manual journal vouchers. Kept automatically: ones that mention an invoice, proforma or bill number, ones that use a
        customer/supplier account (Accounts Receivable / Payable), and opening-balance / capital entries. Everything else is ticked; untick anything you want to keep.
        A ticked JV's reversals are deleted with it, and any bank row it books is re-booked from the bank import.
      </p>
      <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, margin: '0 0 12px', cursor: 'pointer' }}>
        <input type="checkbox" checked={expensesOnly} onChange={e => setExpensesOnly(e.target.checked)} disabled={busy} />
        <span><b>Only delete expenses and money going out</b> <span style={{ color: 'var(--text3)' }}>(keep income, sales and money received)</span></span>
      </label>
      <div style={{ display: 'flex', gap: 6, marginBottom: 10 }}>
        <button className={`chip ${tab === 'delete' ? 'active' : ''}`} onClick={() => setTab('delete')}>To delete ({plan.filter(p => !p.keep).length})</button>
        <button className={`chip ${tab === 'keep' ? 'active' : ''}`} onClick={() => setTab('keep')}>Kept ({plan.filter(p => p.keep).length})</button>
      </div>
      <div className="table-wrap" style={{ maxHeight: '52vh', overflow: 'auto' }}>
        <table>
          <thead><tr>
            <th style={{ width: 28 }}><input type="checkbox" checked={allShownTicked} onChange={toggleShown} disabled={busy || !shown.length} /></th>
            <th>Date</th><th>JV</th><th>Description · accounts</th><th className="r">Amount</th><th>{tab === 'delete' ? 'Note' : 'Why kept'}</th>
          </tr></thead>
          <tbody>
            {shown.length === 0 && <tr><td colSpan={6} style={{ textAlign: 'center', color: 'var(--text3)', padding: 18 }}>Nothing here.</td></tr>}
            {shown.map(p => (
              <tr key={p.entry.id} style={{ opacity: ticked.has(p.entry.id) ? 1 : 0.55 }}>
                <td><input type="checkbox" checked={ticked.has(p.entry.id)} onChange={() => toggle(p.entry.id)} disabled={busy} /></td>
                <td className="mono" style={{ fontSize: 11, whiteSpace: 'nowrap' }}>{fmtDate(p.entry.entry_date)}</td>
                <td className="mono" style={{ fontSize: 11 }}>{p.entry.reference || '—'}</td>
                <td style={{ fontSize: 11.5 }}>{p.entry.description}<div style={{ color: 'var(--text3)', fontSize: 10.5 }}>{p.names.join(' · ')}</div></td>
                <td className="r mono" style={{ fontSize: 11.5 }}>{fmt(p.amount)}</td>
                <td style={{ fontSize: 10.5, color: 'var(--text3)' }}>
                  {p.keep && <div style={{ color: 'var(--green)' }}>{p.keep}</div>}
                  {p.bankRows.length > 0 && <div style={{ color: '#5ca0ff' }}>🏦 books bank row {p.bankRows.map(t => t.reference || fmtDate(t.txn_date)).join(', ')}{ticked.has(p.entry.id) ? ': will be re-booked' : ''}</div>}
                  {p.reversals.length > 0 && <div>↩ has {p.reversals.length} reversal{p.reversals.length === 1 ? '' : 's'}{ticked.has(p.entry.id) ? ' (deleted too)' : ''}</div>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </ModalShell>
  );
}

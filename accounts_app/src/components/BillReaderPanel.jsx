// "Read a supplier bill": upload the supplier's PDF or photo, see what was read, fix anything,
// then fill the purchase bill with it. Nothing is saved until you press "Save bill" as usual.
import { useEffect, useRef, useState } from 'react';
import { fmt } from '../lib/constants.js';
import { readBillFile, uploadBillFile, billFileUrl } from '../lib/billFile.js';
import { GST_SLABS, STATE_BY_CODE } from '../lib/billReader.js';
import { createSupplier } from '../lib/db.js';

const norm = s => String(s || '').toLowerCase().replace(/\b(m\/s|pvt|private|ltd|limited|llp|co|company|the|and|&)\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
const box = { background: 'var(--bg3)', border: '1px dashed var(--border2, var(--border))', borderRadius: 10, padding: '12px 14px', marginBottom: 14 };
const cell = { padding: '4px 6px', fontSize: 12 };
const inp = { width: '100%', padding: '5px 8px', fontSize: 12 };

export function BillReaderPanel({ businessId, ourGstin, parties, attachmentPath, onApply, onAttached }) {
  const [step, setStep] = useState('');
  const [err, setErr] = useState('');
  const [read, setRead] = useState(null);           // { result, how, fileName, fileUrl }
  const [form, setForm] = useState(null);           // editable copy of what was read
  const [busy, setBusy] = useState(false);
  const [applied, setApplied] = useState(false);
  const fileRef = useRef(null);
  const urlRef = useRef('');
  useEffect(() => () => { if (urlRef.current) URL.revokeObjectURL(urlRef.current); }, []);

  async function pick(file) {
    if (!file) return;
    setErr(''); setRead(null); setForm(null); setApplied(false); setStep('Opening the bill…');
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    urlRef.current = URL.createObjectURL(file);
    // Keep the file with the bill whatever happens with the reading.
    uploadBillFile(file, businessId).then(p => onAttached(p)).catch(e => setErr(`Couldn't attach the file (${e.message || e}). You can still fill the bill from it.`));
    try {
      const { result, how } = await readBillFile(file, { ourGstin, onStep: setStep });
      const r = result;
      const byGstin = r.supplierGstin && parties.find(p => String(p.gstin || '').toUpperCase() === r.supplierGstin);
      const byName = !byGstin && r.supplierName && parties.find(p => norm(p.name) && (norm(p.name) === norm(r.supplierName) || norm(r.supplierName).includes(norm(p.name))));
      const match = byGstin || byName || null;
      setRead({ result: r, how, fileName: file.name, fileUrl: urlRef.current, matchedBy: byGstin ? 'GSTIN' : byName ? 'name' : '' });
      setForm({
        party_id: match?.id || (r.supplierName || r.supplierGstin ? 'new' : ''),
        newName: r.supplierName || '', newGstin: r.supplierGstin || '', newState: r.supplierState || '',
        billNo: r.billNo || '', billDate: r.billDate || '', dueDate: r.dueDate || '',
        lines: (r.lines.length ? r.lines : [{ rate: null, taxable: 0 }]).map(l => ({
          description: l.description || r.description || `Goods as per bill ${r.billNo || ''}`.trim(),
          hsn: l.hsn || r.hsn || '', taxable: l.taxable || '', rate: l.rate ?? '',
        })),
      });
    } catch (e) { setErr(e.message || String(e)); }
    setStep('');
  }

  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));
  const setLine = (i, k, v) => setForm(f => ({ ...f, lines: f.lines.map((l, j) => j === i ? { ...l, [k]: v } : l) }));

  async function apply() {
    setBusy(true); setErr('');
    try {
      let party = parties.find(p => p.id === form.party_id) || null;
      if (form.party_id === 'new') {
        if (!form.newName.trim()) throw new Error('Type the supplier\'s name.');
        party = await createSupplier({ business_id: businessId, name: form.newName, gstin: form.newGstin.trim().toUpperCase(), state: form.newState });
      }
      if (!party) throw new Error('Choose the supplier.');
      const lines = form.lines.filter(l => Number(l.taxable) > 0);
      if (!lines.length) throw new Error('Enter the taxable amount.');
      if (lines.some(l => l.rate === '' || l.rate == null)) throw new Error('Choose the GST rate on each line.');
      onApply({
        party,
        invoice_number: form.billNo.trim(), issue_date: form.billDate, due_date: form.dueDate,
        items: lines.map(l => ({ description: l.description.trim() || 'Goods as per bill', hsn_code: l.hsn.trim(), quantity: 1, unit_price: Number(l.taxable), discount_percent: 0, tax_percent: Number(l.rate) })),
        billTotal: read.result.total || null,
      });
      setApplied(true);
    } catch (e) { setErr(e.message || String(e)); }
    setBusy(false);
  }

  async function openAttached() {
    const w = window.open('', '_blank');
    try { const url = await billFileUrl(attachmentPath); if (w) w.location = url; else window.location.assign(url); }
    catch (e) { if (w) w.close(); setErr(e.message || String(e)); }
  }

  const r = read?.result;
  const supplierParties = [...parties].sort((a, b) => (a.type === 'vendor' ? 0 : 1) - (b.type === 'vendor' ? 0 : 1) || a.name.localeCompare(b.name));

  return (
    <div style={box}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <strong style={{ fontSize: 13 }}>📎 Read a supplier bill</strong>
        <span className="hint">PDF or photo. It fills the bill for you to check; nothing is saved until you press Save bill.</span>
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
          {attachmentPath && <button type="button" className="btn btn-ghost btn-sm" onClick={openAttached}>👁 Attached bill</button>}
          <button type="button" className="btn btn-ghost btn-sm" disabled={!!step} onClick={() => fileRef.current?.click()}>{read || attachmentPath ? 'Choose another file' : 'Choose file…'}</button>
        </span>
        <input ref={fileRef} type="file" aria-label="Supplier bill file" accept="application/pdf,image/*" style={{ display: 'none' }}
          onChange={e => { pick(e.target.files?.[0]); e.target.value = ''; }} />
      </div>
      {step && <div className="hint" style={{ marginTop: 8 }}>⏳ {step}</div>}
      {err && <p className="err-msg" style={{ marginTop: 8 }}>{err}</p>}

      {r && form && !applied && (
        <div style={{ marginTop: 12 }}>
          <div className="hint" style={{ marginBottom: 8 }}>
            What I read from <a href={read.fileUrl} target="_blank" rel="noreferrer" style={{ color: "var(--blue)" }}>{read.fileName}</a> ({read.how === 'ocr' ? 'scanned / photo, so check closely' : 'PDF text'}). Change anything that's wrong, then use it.
          </div>
          {r.notes.length > 0 && <div className="info-banner" style={{ color: 'var(--amber)' }}>{r.notes.map((n, i) => <div key={i}>⚠ {n}</div>)}</div>}

          <div className="form-row cols-3">
            <div className="form-group">
              <label>Supplier{read.matchedBy && <span style={{ color: 'var(--green)' }}> · matched by {read.matchedBy}</span>}</label>
              <select aria-label="Supplier from bill" value={form.party_id} onChange={e => set('party_id', e.target.value)}>
                <option value="">Choose…</option>
                <option value="new">＋ New supplier from this bill</option>
                {supplierParties.map(p => <option key={p.id} value={p.id}>{p.name}{p.gstin ? ` · ${p.gstin}` : ''}</option>)}
              </select>
            </div>
            <div className="form-group"><label>Bill number</label><input aria-label="Bill number from bill" value={form.billNo} onChange={e => set('billNo', e.target.value)} /></div>
            <div className="form-group"><label>Bill date</label><input aria-label="Bill date from bill" type="date" value={form.billDate} onChange={e => set('billDate', e.target.value)} /></div>
          </div>
          {form.party_id === 'new' && (
            <div className="form-row cols-3">
              <div className="form-group"><label>New supplier name</label><input aria-label="New supplier name" value={form.newName} onChange={e => set('newName', e.target.value)} /></div>
              <div className="form-group"><label>GSTIN</label><input aria-label="New supplier GSTIN" value={form.newGstin} onChange={e => { const g = e.target.value.toUpperCase(); setForm(f => ({ ...f, newGstin: g, newState: STATE_BY_CODE[g.slice(0, 2)] || f.newState })); }} /></div>
              <div className="form-group"><label>State</label><input aria-label="New supplier state" value={form.newState} onChange={e => set('newState', e.target.value)} /></div>
            </div>
          )}

          <table style={{ width: '100%', borderCollapse: 'collapse', marginBottom: 8 }}>
            <thead><tr className="hint"><th style={{ ...cell, textAlign: 'left' }}>Item(s)</th><th style={{ ...cell, textAlign: 'left', width: 110 }}>HSN</th><th style={{ ...cell, textAlign: 'right', width: 130 }}>Taxable ₹</th><th style={{ ...cell, width: 90 }}>GST %</th></tr></thead>
            <tbody>
              {form.lines.map((l, i) => (
                <tr key={i}>
                  <td style={cell}><input aria-label={`Item ${i + 1}`} value={l.description} onChange={e => setLine(i, 'description', e.target.value)} style={inp} /></td>
                  <td style={cell}><input aria-label={`HSN ${i + 1}`} value={l.hsn} placeholder="e.g. 6006" onChange={e => setLine(i, 'hsn', e.target.value)} style={inp} /></td>
                  <td style={cell}><input aria-label={`Taxable ${i + 1}`} type="number" step="0.01" value={l.taxable} onChange={e => setLine(i, 'taxable', e.target.value)} style={{ ...inp, textAlign: 'right', fontFamily: 'var(--mono)' }} /></td>
                  <td style={cell}>
                    <select aria-label={`GST rate ${i + 1}`} value={l.rate} onChange={e => setLine(i, 'rate', e.target.value === '' ? '' : Number(e.target.value))} style={inp}>
                      <option value="">?</option>{GST_SLABS.map(s => <option key={s} value={s}>{s}%</option>)}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap', fontFamily: 'var(--mono)', fontSize: 12, marginBottom: 10 }}>
            <span className="hint">On the bill:</span>
            <span>Taxable {fmt(r.taxable)}</span>
            {r.igst > 0 ? <span>IGST {fmt(r.igst)}</span> : <><span>CGST {fmt(r.cgst)}</span><span>SGST {fmt(r.sgst)}</span></>}
            <strong>Total {fmt(r.total)}</strong>
            <span style={{ color: r.adds ? 'var(--green)' : 'var(--amber)' }}>{r.adds ? '✓ adds up' : '⚠ doesn\'t add up, check'}</span>
            {form.dueDate && <span className="hint">Due {form.dueDate}</span>}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={apply}>{busy ? 'Filling…' : '✓ Use these details'}</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setRead(null); setForm(null); }}>Type it myself</button>
          </div>
        </div>
      )}
      {applied && <div className="hint" style={{ marginTop: 8, color: 'var(--green)' }}>✓ Filled below from the bill. Check the lines and total, then Save bill.</div>}
    </div>
  );
}

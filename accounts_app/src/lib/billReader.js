// billReader.js — pull the main details out of a supplier's bill text (from a PDF or OCR).
// Every GST tax invoice must show the supplier's GSTIN, bill number and date, taxable value,
// CGST / SGST or IGST and the total, so we look for those wherever they are on the page and
// check them against each other. Item lines vary too much between suppliers, so the bill is
// booked as one line per GST rate. Everything found is shown to you to check before saving.

export const GST_SLABS = [0, 0.25, 3, 5, 12, 18, 28];

// ── GSTIN ────────────────────────────────────────────────────────────────────────────────
const GSTIN_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
export function gstinChecksumOk(g) {
  if (!/^[0-9]{2}[A-Z0-9]{13}$/.test(g)) return false;
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const v = GSTIN_CHARS.indexOf(g[i]);
    const p = v * (i % 2 ? 2 : 1);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return GSTIN_CHARS[(36 - (sum % 36)) % 36] === g[14];
}
// OCR mixes up O/0, I/1, S/5, B/8 and Z/2: put the right kind of character in each position.
const toDigit = { O: '0', D: '0', Q: '0', I: '1', L: '1', S: '5', B: '8', Z: '2', G: '6' };
const toLetter = { 0: 'O', 1: 'I', 5: 'S', 8: 'B', 2: 'Z', 6: 'G' };
const SHAPE = 'DDLLLLLDDDDLXZX';   // D digit, L letter, X either, Z the letter Z
function fixGstin(raw) {
  const s = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.length !== 15) return null;
  let out = '';
  for (let i = 0; i < 15; i++) {
    let c = s[i]; const want = SHAPE[i];
    if (want === 'D' && !/[0-9]/.test(c)) c = toDigit[c] || c;
    if (want === 'L' && !/[A-Z]/.test(c)) c = toLetter[c] || c;
    if (want === 'Z' && c === '2') c = 'Z';
    out += c;
  }
  return /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/.test(out) ? out : null;
}
export function findGstins(text) {
  const out = [];
  const re = /[0-9OQDIl][0-9OQDIl][A-Z0-9]{3}[A-Z0-9]{2}[0-9A-Z]{4}[A-Z0-9][0-9A-Z][Z2][0-9A-Z]/gi;
  const flat = text.replace(/(\w)[ ]?(?=\w)/g, '$1');   // OCR sometimes puts spaces inside the GSTIN
  for (const src of [text, flat]) {
    for (const m of src.matchAll(re)) {
      const g = fixGstin(m[0]);
      if (g && !out.some(x => x.gstin === g)) out.push({ gstin: g, valid: gstinChecksumOk(g), at: src === text ? m.index : -1 });
    }
  }
  return out.sort((a, b) => (b.valid - a.valid));
}
export const STATE_BY_CODE = {
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand', '06': 'Haryana',
  '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh', '13': 'Nagaland',
  '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal', '20': 'Jharkhand',
  '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat', '26': 'Dadra and Nagar Haveli and Daman and Diu',
  '27': 'Maharashtra', '29': 'Karnataka', '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh',
};

// ── numbers and dates ────────────────────────────────────────────────────────────────────
// "1,23,456.50" / "123456.5" / "Rs. 1,234/-" → number. Ignores percentages.
const NUM_RE = /(?<![\w.%@\/-])(?:₹|rs\.?|inr)?\s*(\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d+\.\d{1,2}|\d+)(?:\s*\/-)?(?!\s*%|\d|[\/-]\d)/gi;
export function amountsIn(line) {
  const out = [];
  for (const m of line.matchAll(NUM_RE)) {
    const v = Number(m[1].replace(/,/g, ''));
    if (Number.isFinite(v)) out.push(v);
  }
  return out;
}
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const pad = n => String(n).padStart(2, '0');
function mkDate(y, m, d) {
  y = Number(y); m = Number(m); d = Number(d);
  if (y < 100) y += 2000;
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31 && y >= 2015 && y <= 2099)) return null;
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCMonth() !== m - 1) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}
export function datesIn(line) {
  const out = [];
  for (const m of line.matchAll(/\b(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})\b/g)) { const d = mkDate(m[1], m[2], m[3]); if (d) out.push(d); }
  for (const m of line.matchAll(/\b(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2,4})\b/g)) { const d = mkDate(m[3], m[2], m[1]); if (d) out.push(d); }   // Indian: day first
  for (const m of line.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?[\s\-\/.,]*([A-Za-z]{3,9})[\s\-\/.,']*(\d{2,4})\b/g)) {
    const mo = MONTHS[m[2].toLowerCase().slice(0, 4)] || MONTHS[m[2].toLowerCase().slice(0, 3)];
    if (mo) { const d = mkDate(m[3], mo, m[1]); if (d) out.push(d); }
  }
  for (const m of line.matchAll(/\b([A-Za-z]{3,9})[\s\-.]+(\d{1,2}),?[\s\-]+(\d{4})\b/g)) {
    const mo = MONTHS[m[1].toLowerCase().slice(0, 3)];
    if (mo) { const d = mkDate(m[3], mo, m[2]); if (d) out.push(d); }
  }
  return out;
}

// ── the reader ───────────────────────────────────────────────────────────────────────────
const near = (a, b, tol = 1.5) => Math.abs(a - b) <= tol;
const r2 = v => Math.round(v * 100) / 100;

// text: the bill's text, lines separated by \n. ourGstin: your own GSTIN (so it isn't taken as the supplier's).
export function readBill(text, { ourGstin = '' } = {}) {
  // Lines from a PDF may hold several columns separated by " | ". 'lines' keeps the row; 'cells' the columns.
  const rows = String(text || '').split(/\r?\n/).map(l => l.replace(/[ \t]+/g, ' ').trim()).filter(Boolean);
  const cells = rows.map(l => l.split(/\s\|\s/).map(c => c.trim()).filter(Boolean));
  const lines = rows.map(l => l.replace(/\s\|\s/g, '   '));
  const all = rows.map(l => l.replace(/\s\|\s/g, '\n')).join('\n');
  // The value printed under a label in the same column on the next row ("Invoice No." / "MH/1234/24-25").
  const below = (labelRe) => {
    for (let i = 0; i < cells.length - 1; i++) {
      const k = cells[i].findIndex(c => labelRe.test(c));
      if (k < 0 || cells[i].length < 2 && cells[i + 1].length < 2) continue;
      const v = cells[i + 1][k] ?? (cells[i + 1].length === 1 ? cells[i + 1][0] : null);
      if (v) return v;
    }
    return '';
  };
  const notes = [];

  // Supplier GSTIN: the first valid one that isn't yours (the seller's is printed first on a bill).
  const ours = String(ourGstin || '').toUpperCase();
  const gstins = findGstins(all).filter(g => g.gstin !== ours);
  const firstPos = g => { const i = all.toUpperCase().indexOf(g.gstin); return i < 0 ? 1e9 : i; };
  const sup = gstins.filter(g => g.valid).sort((a, b) => firstPos(a) - firstPos(b))[0] || gstins[0] || null;
  const supplierGstin = sup?.gstin || '';
  if (sup && !sup.valid) notes.push('The supplier GSTIN read from the bill fails the GSTIN check; compare it with the bill.');

  // Supplier name: "M/s …", or the line(s) just above the supplier's GSTIN / at the top.
  const SKIP = /tax\s*invoice|invoice|original|duplicate|triplicate|recipient|transporter|bill of supply|estimate|gstin|phone|ph\.|mob|e-?mail|@|www\.|road|marg|nagar|street|sector|block|plot|floor|near|opp|pin|\b\d{6}\b|state|code|delhi|mumbai|india|page \d|shop|bazar|bazaar|chowk|market|gali|lane|house|building|complex|estate|phase|colony|village|dist\b|buyer|bill to|ship to|consignee/i;
  let supplierName = '';
  const ms = all.match(/M\/s\.?\s*([A-Z][A-Za-z0-9&.,'()\- ]{2,60})/);
  const gIdx = supplierGstin ? lines.findIndex(l => l.toUpperCase().replace(/\s/g, '').includes(supplierGstin)) : -1;
  const pickName = (from, to) => {   // the topmost line in the block that looks like a name
    for (let i = Math.max(0, to); i <= from; i++) {
      const l = (cells[i]?.[0] || lines[i]).replace(/^(seller|supplier|from|sold by|consignor)\s*[:\-]?\s*/i, '');
      if (l.length >= 3 && l.length <= 70 && /[A-Za-z]{3}/.test(l) && !SKIP.test(l) && !/^\d/.test(l)) return l.replace(/[:\-|]+$/, '').trim();
    }
    return '';
  };
  if (gIdx > 0) supplierName = pickName(gIdx - 1, gIdx - 5);
  if (!supplierName) { for (let i = 0; i < Math.min(6, lines.length) && !supplierName; i++) supplierName = pickName(i, i); }
  if (!supplierName && ms && !/^(the )?(buyer|consignee)/i.test(ms[1])) supplierName = ms[1].trim();

  // Bill number
  let billNo = '';
  const NO_RE = /(?:invoice|inv|bill|tax\s*invoice)\s*(?:no|number|num|#)\.?\s*[:\-.#]?\s*([A-Z0-9][A-Z0-9\/\-_.]{0,24})/i;
  for (const l of cells.flat()) {
    const m = l.match(NO_RE);
    if (m && !/^(date|dated|dt)$/i.test(m[1]) && /\d/.test(m[1])) { billNo = m[1].replace(/[.\-\/]+$/, ''); break; }
  }
  if (!billNo) {   // label in one row, value under it in the next
    const v = below(/^(tax\s*)?(invoice|bill|inv)\s*(no|number|#)\.?\s*[:\-]?$/i);
    const m = v.match(/^([A-Z0-9][A-Z0-9\/\-_.]{0,24})/i);
    if (m && /\d/.test(m[1])) billNo = m[1];
  }
  if (!billNo) {
    const i = lines.findIndex(l => /^(invoice|bill|inv)\s*(no|number|#)\.?\s*[:\-]?\s*(dated?|date)?$/i.test(l));
    if (i >= 0 && lines[i + 1]) { const m = lines[i + 1].match(/^([A-Z0-9][A-Z0-9\/\-_.]{0,24})/i); if (m && /\d/.test(m[1])) billNo = m[1]; }
  }

  // Bill date: a date on a line saying date (not due / order / challan / e-way), else the first date.
  let billDate = '', dueDate = '';
  for (const l of lines) {
    if (!/date|dated|\bdt\b/i.test(l)) continue;
    const ds = datesIn(l); if (!ds.length) continue;
    if (/due|payment\s*by/i.test(l)) { dueDate = dueDate || ds[0]; continue; }
    if (/order|challan|e-?way|\bpo\b|dispatch|lr\b|ack/i.test(l)) continue;
    if (!billDate) billDate = ds[0];
  }
  if (!billDate) { const ds = datesIn(below(/^(dated?|invoice\s*date|bill\s*date)\s*[:\-]?$/i)); if (ds.length) billDate = ds[0]; }
  if (!billDate) { for (const l of lines) { const ds = datesIn(l); if (ds.length) { billDate = ds[0]; break; } } }

  // Money. Each labelled line gives candidates; the biggest is usually the bill-level figure
  // (item rows repeat smaller ones). Then we check they add up.
  const pick = (re, not) => {
    const vals = [];
    lines.forEach((l, i) => {
      if (!re.test(l) || (not && not.test(l))) return;
      let a = amountsIn(l.replace(re, ' '));
      if (!a.length && l.length <= 24 && lines[i + 1] && !/[A-Za-z]{4}/.test(lines[i + 1])) a = amountsIn(lines[i + 1]);   // 'CGST :' with the value on the next line
      vals.push(...a.filter(v => v > 0));
    });
    return vals;
  };
  const cgstC = pick(/\bc\.?\s?gst\b|central\s*tax/i, /gstin/i);
  const sgstC = pick(/\b(s|ut)\.?\s?gst\b|state\s*tax|ut\s*tax/i, /gstin/i);
  const igstC = pick(/\bi\.?\s?gst\b|integrated\s*tax/i, /gstin/i);
  const taxableC = pick(/taxable\s*(value|amount|amt|val)|assessable\s*value|sub\s*-?\s*total|total\s*before\s*tax|net\s*amount\s*before/i);
  const totalC = pick(/grand\s*total|invoice\s*(total|value|amount)|total\s*(invoice\s*)?(amount|value)|amount\s*payable|net\s*(payable|amount)|total\s*(rs|inr|₹)|^total\b|bill\s*amount|amount\s*\(?in\s*figures|total\s*amount\s*after\s*tax/i,
    /total\s*(tax|qty|quantity|gst|cgst|sgst|igst|pcs|pieces)|taxable|before\s*tax|in\s*words/i);
  const roundC = pick(/round(ed)?\s*-?\s*off|rounding/i);

  const max = a => (a.length ? Math.max(...a) : 0);
  let cgst = max(cgstC), sgst = max(sgstC), igst = max(igstC);
  // CGST and SGST are always equal: if one was misread, take the matching value.
  if (cgst && sgst && !near(cgst, sgst, 0.05)) {
    const both = cgstC.filter(v => sgstC.some(w => near(v, w, 0.05)));
    if (both.length) { cgst = sgst = Math.max(...both); } else notes.push('CGST and SGST on the bill don\'t match; check them.');
  } else if (cgst && !sgst) sgst = cgst; else if (sgst && !cgst) cgst = sgst;
  if (igst && cgst) {   // a bill has one or the other; keep the side that adds up
    notes.push('The bill mentions both IGST and CGST/SGST; check which applies.');
  }
  // Bills with two GST rates print one tax line per rate ("IGST @12% 144", "IGST @5% 150"): add those up too.
  const perRate = kindRe => {
    const m = new Map();
    for (const l of lines) {
      const k = l.match(kindRe); if (!k || /gstin/i.test(l)) continue;
      const r = l.match(/(\d{1,2}(?:\.\d{1,2})?)\s*%/); if (!r) continue;
      const a = amountsIn(l.replace(/\d{1,2}(\.\d{1,2})?\s*%/g, ' ')).filter(v => v > 0);
      if (a.length) m.set(r[1], Math.max(m.get(r[1]) || 0, Math.max(...a)));
    }
    return m.size > 1 ? r2([...m.values()].reduce((s, v) => s + v, 0)) : 0;
  };
  const igstSum = perRate(/\bi\.?\s?gst\b|integrated\s*tax/i), cgstSum = perRate(/\bc\.?\s?gst\b|central\s*tax/i);
  const taxOptions = [...new Set([r2(igst || (cgst + sgst)), igstSum, cgstSum ? r2(cgstSum * 2) : 0].filter(v => v > 0))];
  let tax = taxOptions[0] || 0;

  // Total and taxable: choose the pair that adds up with the tax, if any does.
  let taxable = 0, total = 0, round = max(roundC.filter(v => v < 1));
  const totals = [...new Set(totalC)].sort((a, b) => b - a);
  const taxables = [...new Set(taxableC)].sort((a, b) => b - a);
  const taxableTry = [...taxables, ...totals.slice(1)];   // a 'Total' row of the tax summary is often the taxable value
  outer: for (const tx of taxOptions) for (const t of totals) {
    for (const x of taxableTry) if (x < t && near(x + tx, t, 1.5)) { total = t; taxable = x; tax = tx; break outer; }
  }
  if (tax === igstSum && igstSum) igst = igstSum;
  if (cgstSum && tax === r2(cgstSum * 2)) { cgst = sgst = cgstSum; }
  if (!total && totals.length && tax) {
    for (const t of totals) { const x = r2(t - tax - 0); if (x > 0 && x >= tax) { total = t; taxable = x; break; } }
    if (taxable && taxables.length && !taxables.some(x => near(x, taxable, 1.5))) notes.push('Taxable value worked out as total minus GST; the bill\'s own taxable figure didn\'t add up.');
  }
  if (!total && totals.length) total = totals[0];
  if (!taxable && taxables.length) taxable = taxables[0];
  if (!taxable && total && !tax) taxable = total;
  if (taxable && !total) total = r2(taxable + tax);
  if (total && taxable && tax && !near(taxable + tax, total, 1.5)) notes.push(`Taxable ${taxable} + GST ${tax} = ${r2(taxable + tax)}, but the total read is ${total}. Check the amounts.`);

  // GST rate(s). One slab if tax / taxable lands on one; otherwise look for rates printed on the tax lines.
  let rate = null, lines2 = [];
  if (taxable > 0) {
    const pct = (tax / taxable) * 100;
    const slab = GST_SLABS.find(s => Math.abs(s - pct) <= Math.max(0.15, s * 0.01));
    if (slab != null) rate = slab;
  }
  if (rate != null) lines2 = [{ rate, taxable: r2(taxable) }];
  else if (taxable > 0) {
    // mixed rates: "CGST @ 2.5%  250.00" / "IGST 12% 1,200" lines → taxable per rate = tax / rate
    const byRate = new Map();
    for (const l of lines) {
      const m = l.match(/\b(c|s|ut|i)\.?\s?gst\b[^%\d]*?(\d{1,2}(?:\.\d{1,2})?)\s*%/i);
      if (!m) continue;
      let r = Number(m[2]); if (/^(c|s|ut)/i.test(m[1])) r *= 2;
      if (!GST_SLABS.includes(r)) continue;
      const a = amountsIn(l.replace(/\d{1,2}(\.\d{1,2})?\s*%/g, ' ')).filter(v => v > 0);
      if (!a.length) continue;
      const v = Math.max(...a) * (/^(c|s|ut)/i.test(m[1]) ? 2 : 1);   // whole GST at this rate (CGST + SGST, or IGST)
      byRate.set(r, Math.max(byRate.get(r) || 0, v));
    }
    const split = [...byRate].map(([r, t]) => ({ rate: r, taxable: r2(t / (r / 100)) }));
    if (split.length && near(split.reduce((s, x) => s + x.taxable, 0), taxable, Math.max(2, taxable * 0.01))) lines2 = split;
    else { lines2 = [{ rate: null, taxable: r2(taxable) }]; notes.push('Couldn\'t tell the GST rate: tax ÷ taxable isn\'t one GST slab. Set the rate on the line.'); }
  }

  // Item rows: after a header mentioning HSN, the first 4/6/8-digit whole number on a row is its HSN;
  // the words before it are the item. Used for the line's HSN and description.
  const items = [];
  const hIdx = lines.findIndex(l => /\bhsn\b|\bsac\b/i.test(l) && /desc|item|particular|goods|product/i.test(l));
  if (hIdx >= 0) {
    for (let i = hIdx + 1; i < lines.length; i++) {
      const l = lines[i];
      if (/\b(total|taxable|cgst|sgst|igst|round|amount chargeable|in words)\b/i.test(l)) break;
      const m = l.match(/^(.*?)\s(\d{4}(?:\d{2}){0,2})(?=\s|$)/);
      if (!m) continue;
      const desc = m[1].replace(/^\s*\d{1,3}[.)]?\s+/, '').replace(/\s{2,}/g, ' ').trim();
      const rm = l.match(/(\d{1,2}(?:\.\d{1,2})?)\s*%/);
      if (desc && /[A-Za-z]{2}/.test(desc)) items.push({ desc, hsn: m[2], rate: rm ? Number(rm[1]) : null });
    }
  }
  const hsnCount = new Map(); items.forEach(x => hsnCount.set(x.hsn, (hsnCount.get(x.hsn) || 0) + 1));
  const hsn = [...hsnCount].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
  const description = items.length ? items.map(x => x.desc).slice(0, 3).join(', ').slice(0, 90) + (items.length > 3 ? ` +${items.length - 3} more` : '') : '';

  // Give each GST-rate line its own items' HSN and names when the rows show their rate.
  for (const ln of lines2) {
    const mine = items.filter(x => x.rate === ln.rate);
    const use = lines2.length > 1 && mine.length ? mine : items;
    ln.hsn = use[0]?.hsn || hsn;
    ln.description = use.length ? use.map(x => x.desc).slice(0, 3).join(', ').slice(0, 90) : '';
  }

  const interstate = igst > 0 ? true : cgst > 0 ? false : null;
  const found = {
    supplierGstin, supplierName, supplierState: supplierGstin ? STATE_BY_CODE[supplierGstin.slice(0, 2)] || '' : '',
    billNo, billDate, dueDate, taxable: r2(taxable), cgst: r2(igst ? 0 : cgst), sgst: r2(igst ? 0 : sgst), igst: r2(igst), tax, total: r2(total),
    roundOff: round || 0, interstate, lines: lines2, hsn, description, items,
  };
  const missing = [['supplierGstin', 'supplier GSTIN'], ['billNo', 'bill number'], ['billDate', 'bill date'], ['total', 'total']].filter(([k]) => !found[k]).map(([, l]) => l);
  if (missing.length) notes.push(`Couldn't find: ${missing.join(', ')}.`);
  const adds = !!(found.total && found.taxable && near(found.taxable + found.tax, found.total, 1.5));
  return { ...found, adds, notes, textLength: all.length };
}

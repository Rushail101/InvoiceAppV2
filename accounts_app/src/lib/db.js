// db.js — all Supabase queries in one place
import { classifyBankTransaction } from './automation.js';
import { invoiceDue, payModeFromNarration } from './constants.js';

export let supabase = null;

export function initSupabase(client) { supabase = client; }

// Throw on a Supabase error instead of silently carrying on. Several writes
// below used to ignore { error }, so a failed delete/update looked like it
// worked until the next refresh.
function must(res, what) {
  if (res?.error) throw new Error(`${what} failed: ${res.error.message}`);
  return res?.data;
}

// journal_entries.source_id has no foreign key, so deleting the record a
// journal came from (payment, expense, bank row, purchase bill) left the
// journal behind and P&L / Trial Balance kept counting money that no longer
// existed. Every delete below now removes its journals too. journal_lines
// cascade from journal_entries.
async function deleteJournalsFor(source, ids) {
  const list = (Array.isArray(ids) ? ids : [ids]).filter(Boolean);
  if (!list.length) return;
  must(await supabase.from('journal_entries').delete().eq('source', source).in('source_id', list), 'Removing linked journal entries');
}

// ── Generic ────────────────────────────────────────────────────────────────────
async function q(table, method, ...args) {
  const { data, error } = await supabase.from(table)[method](...args);
  if (error) throw error;
  return data;
}

// Supabase/PostgREST caps any single .select() response at a default of
// 1000 rows, silently — no error, just a truncated array. Any table that
// grows past that (journal_lines is usually first, since every voucher
// writes 2+ rows) starts dropping its newest rows from what the app sees,
// which is why journal entries can suddenly show ₹0.00 debit/credit even
// though the entry itself is fine.
//
// This helper pages with .range(). The first request also returns the exact
// row count, so every remaining page is then fetched in parallel instead of
// one after another. `id` is always appended as the last ORDER BY: paging over
// a non-unique ordering (or none) can skip or repeat rows at page boundaries.
async function fetchAll(table, { order, select } = {}) {
  const pageSize = 1000;
  const orders = [...(Array.isArray(order) ? order : (order ? [order] : [])), { column: 'id' }];
  const page = (from, withCount) => {
    let query = supabase.from(table).select(select || '*', withCount ? { count: 'exact' } : undefined);
    for (const o of orders) query = query.order(o.column, { ascending: o.ascending !== false });
    return query.range(from, from + pageSize - 1);
  };

  const first = await page(0, true);
  if (first.error) throw first.error;
  const rows = first.data || [];
  const total = first.count;
  if (rows.length < pageSize || total == null || total <= pageSize) return rows;

  const pageCount = Math.ceil(total / pageSize);
  const rest = await Promise.all(Array.from({ length: pageCount - 1 }, (_, i) => page((i + 1) * pageSize)));
  let all = rows;
  for (const r of rest) {
    if (r.error) throw r.error;
    all = all.concat(r.data || []);
  }
  return all;
}

// ── Load data ──────────────────────────────────────────────────────────────────
// Split in two so the app opens fast:
//   loadCore()  — the small tables every screen needs; loaded on start and on every refresh.
//   loadHeavy() — the big tables (journal lines, bank transactions, invoice line items),
//                 fetched only the first time a screen that needs them is opened.
// Partners (sql/migrations/010_partners.sql). Until that SQL is run the Partners page asks for it.
async function loadPartnersSafe() {
  try { return { partners: await fetchAll('partners', { order: { column: 'name', ascending: true } }), ready: true }; }
  catch (e) {
    if (/does not exist|schema cache|could not find the table|relation/i.test(e?.message || String(e))) return { partners: [], ready: false };
    throw e;
  }
}

export async function loadCore() {
  const [biz, inv, par, exp, pay, accs, banks, itms, dcs, cns, dns, pts] = await Promise.all([
    fetchAll('businesses', { order: { column: 'name', ascending: true } }),
    fetchAll('invoices', { order: { column: 'created_at', ascending: false } }),
    fetchAll('parties', { order: { column: 'name', ascending: true } }),
    fetchAll('expenses', { order: [{ column: 'expense_date', ascending: false }, { column: 'created_at', ascending: false }] }),
    fetchAll('payments', { order: [{ column: 'payment_date', ascending: false }, { column: 'created_at', ascending: false }] }),
    fetchAll('accounts', { order: { column: 'code', ascending: true } }),
    fetchAll('bank_accounts', { order: { column: 'name', ascending: true } }),
    fetchAll('items', { order: { column: 'name', ascending: true } }),
    fetchAll('delivery_challans', { order: { column: 'challan_date', ascending: false } }),
    fetchAll('credit_notes', { order: { column: 'created_at', ascending: false } }),
    fetchAll('debit_notes', { order: { column: 'created_at', ascending: false } }),
    loadPartnersSafe(),
  ]);
  return {
    businesses: biz, invoices: inv, parties: par, expenses: exp, payments: pay,
    accounts: accs, bankAccounts: banks, items: itms, challans: dcs,
    creditNotes: cns, debitNotes: dns, partners: pts.partners, partnersReady: pts.ready,
  };
}

// Group name -> loader. Each returns the state keys it fills.
const HEAVY_LOADERS = {
  journal: async () => {
    const [jnl, jlines] = await Promise.all([
      fetchAll('journal_entries', { order: [{ column: 'entry_date', ascending: false }, { column: 'created_at', ascending: false }] }),
      fetchAll('journal_lines'),
    ]);
    return { journalEntries: jnl, journalLines: jlines };
  },
  bankTxns: async () => ({
    bankTransactions: await fetchAll('bank_transactions', { order: { column: 'txn_date', ascending: false } }),
  }),
  invoiceItems: async () => ({ invoiceItems: await fetchAll('invoice_items') }),
  // bank_txn_links comes from sql/migrations/002_bank_txn_links.sql. Until that has been run the
  // app must keep working, so a missing table is reported as "not ready" instead of throwing.
  bankLinks: async () => {
    try {
      return { bankLinks: await fetchAll('bank_txn_links'), bankLinksReady: true, bankLinksError: '' };
    } catch (e) {
      const msg = e?.message || String(e);
      if (/does not exist|schema cache|could not find the table|relation/i.test(msg)) {
        return { bankLinks: [], bankLinksReady: false, bankLinksError: msg };
      }
      throw e;
    }
  },
  // reviewed_doubles comes from sql/migrations/007_reviewed_doubles.sql (optional, like bankLinks).
  reviewedDoubles: async () => {
    try {
      return { reviewedDoubles: await fetchAll('reviewed_doubles'), reviewedDoublesReady: true };
    } catch (e) {
      if (/does not exist|schema cache|could not find the table|relation/i.test(e?.message || String(e))) return { reviewedDoubles: [], reviewedDoublesReady: false };
      throw e;
    }
  },
};
export const HEAVY_GROUPS = Object.keys(HEAVY_LOADERS);
export async function loadHeavy(group) { return HEAVY_LOADERS[group](); }

// ── Businesses ─────────────────────────────────────────────────────────────────
export async function saveBusiness(data, id) {
  if (id) {
    const { error } = await supabase.from('businesses').update(data).eq('id', id);
    if (error) throw error;
  } else {
    const { error } = await supabase.from('businesses').insert(data);
    if (error) throw error;
  }
}
export async function deleteBusiness(id) {
  const { error } = await supabase.from('businesses').delete().eq('id', id);
  if (error) throw error;
}

// ── Item Master ────────────────────────────────────────────────────────────────
export async function saveItem(rawData, id) {
  // `brand` needs sql/migrations/001_items_brand.sql. Leave it out when blank so
  // saving still works on a database that hasn't been migrated yet.
  const data = { ...rawData };
  if (!data.brand || !String(data.brand).trim()) delete data.brand; else data.brand = String(data.brand).trim();
  if (id) {
    const { error } = await supabase.from('items').update(data).eq('id', id);
    if (error) throw error;
  } else {
    const { error } = await supabase.from('items').insert(data);
    if (error) throw error;
  }
}
export async function deleteItem(id) {
  const { error } = await supabase.from('items').delete().eq('id', id);
  if (error) throw error;
}

// ── Parties ────────────────────────────────────────────────────────────────────
export async function saveNewParty(data) {
  const { data: row, error } = await supabase.from('parties').insert(data).select().single();
  if (error) throw error;
  return row;
}
export async function saveParty(data, id) {
  if (id) {
    const { error } = await supabase.from('parties').update(data).eq('id', id);
    if (error) throw error;
  } else {
    const { error } = await supabase.from('parties').insert(data);
    if (error) throw error;
  }
}
// A supplier added straight from a bill that was read ("Read a supplier bill").
export async function createSupplier({ business_id, name, gstin, state }) {
  const { data, error } = await supabase.from('parties')
    .insert({ business_id, name: name.trim(), gstin: gstin || null, state: state || null, type: 'vendor' })
    .select().single();
  if (error) throw error;
  return data;
}
// ── Partners ─────────────────────────────────────────────────────────────────
// The account named def.name for this business, created (with the next free code from def.codeFrom) if missing.
async function ensureAccount(def, bizId, accounts) {
  const mine = accounts.filter(a => a.business_id === bizId);
  const hit = mine.find(a => a.name.trim().toLowerCase() === def.name.trim().toLowerCase());
  if (hit) return hit.id;
  const used = new Set(mine.map(a => String(a.code)));
  let code = def.codeFrom; while (used.has(String(code))) code++;
  const { data, error } = await supabase.from('accounts')
    .insert({ business_id: bizId, code: String(code), name: def.name, group: def.group, sub_group: def.sub_group, description: def.description })
    .select().single();
  if (error) throw error;
  accounts.push(data);
  return data.id;
}

// Save a partner. make = { capital: true, drawings: true, loan: true } creates "Capital A/c – Name" etc. when the
// partner doesn't have that account yet; data.loan_account_id can instead point at a loan account you already have.
export async function savePartner(data, id, { accounts, make = {} }) {
  const { PER_PARTNER } = await import('./partners.js');
  const accs = [...accounts];
  const row = { ...data };
  const nm = row.name.trim();
  if (make.capital && !row.capital_account_id) row.capital_account_id = await ensureAccount(PER_PARTNER.capital(nm), row.business_id, accs);
  if (make.drawings && !row.drawings_account_id) row.drawings_account_id = await ensureAccount(PER_PARTNER.drawings(nm), row.business_id, accs);
  if (make.loan && !row.loan_account_id) row.loan_account_id = await ensureAccount(PER_PARTNER.loan(nm), row.business_id, accs);
  for (const k of ['capital_account_id', 'drawings_account_id', 'loan_account_id']) if (row[k] === '') row[k] = null;
  if (id) must(await supabase.from('partners').update(row).eq('id', id), 'Partner save');
  else must(await supabase.from('partners').insert(row), 'Partner save');
}

// Book a month for the planned rows (lib/partners.js planMonth). Skips rows already booked / with nothing to book.
export async function bookPartnerMonth(rows, accounts, bizId) {
  const { SHARED, linesFor, monthLabel } = await import('./partners.js');
  const accs = [...accounts];
  const ids = {
    remuneration: await ensureAccount(SHARED.remuneration, bizId, accs),
    interest: await ensureAccount(SHARED.interest, bizId, accs),
    tds: await ensureAccount(SHARED.tds, bizId, accs),
  };
  let done = 0;
  for (const r of rows) {
    if (r.already || r.nothing || r.problems.length) continue;
    const { data: dupe } = await supabase.from('journal_entries').select('id').eq('source', 'partner_month').eq('source_id', r.partner.id).eq('entry_date', r.date).limit(1);
    if (dupe && dupe.length) continue;   // booked meanwhile (another tab)
    const lines = linesFor(r, ids);
    if (!lines.length) continue;
    await saveJournal({
      business_id: bizId, entry_date: r.date, reference: `PARTNER/${r.ym}`,
      description: `Partner salary & interest – ${monthLabel(r.ym)} – ${r.partner.name}`,
      narration: [r.salary && `Salary ${r.salary}`, r.intCap && `interest on capital ${r.intCap}`, r.intLoan && `interest on loan ${r.intLoan}`, r.tds && `TDS ${r.tds} (year so far ${r.yearTotal})`].filter(Boolean).join(', '),
      source: 'partner_month', source_id: r.partner.id,
    }, lines);
    done++;
  }
  return done;
}

export async function deleteParty(id) {
  const { error } = await supabase.from('parties').delete().eq('id', id);
  if (error) throw error;
}

// ── Accounts (Chart of Accounts) ───────────────────────────────────────────────
export async function saveAccount(data, id) {
  if (id) must(await supabase.from('accounts').update(data).eq('id', id), 'Account save');
  else must(await supabase.from('accounts').insert({ ...data, business_id: data.business_id }), 'Account save');
}
// Adds only the default accounts this business doesn't have yet (matched by
// name), so pressing "Seed" twice no longer creates duplicate ledgers.
export async function seedAccounts(bizId, defaults, existing = []) {
  const have = new Set(existing.filter(a => a.business_id === bizId).map(a => a.name.trim().toLowerCase()));
  const rows = defaults.filter(a => !have.has(a.name.trim().toLowerCase())).map(a => ({ ...a, business_id: bizId }));
  if (rows.length) must(await supabase.from('accounts').insert(rows), 'Seeding accounts');
  return rows.length;
}

// ── Invoices ───────────────────────────────────────────────────────────────────// Safe column list — only fields that exist in the DB schema
// This prevents "column not found" errors when running old schema versions
const INV_COLS = [
  'business_id','party_id','invoice_number','type','status',
  'issue_date','due_date','notes','discount_percent','discount_amount',
  'subtotal','cgst_amount','sgst_amount','igst_amount','tax_amount',
  'total','is_interstate','tds_amount','reverse_charge','ship_to_address',
  'itc_eligible','itc_ineligible_reason','purchase_order_ref','grn_ref','journal_posted',
  'party_gstin_snapshot', 'attachment_path',
  'ops_order_key','po_number',   // link to a production order (sql/integration/001)
];

function pickInvCols(data) {
  return Object.fromEntries(
    Object.entries(data).filter(([k, v]) => INV_COLS.includes(k)
      // integration columns only exist after sql/integration/001 — leave them out when unused
      && !(['ops_order_key', 'po_number', 'attachment_path'].includes(k) && (v == null || v === '')))
  );
}

export async function saveInvoice(inv, items, id) {
  const invData = pickInvCols(inv);
  let rid = id;
  if (id) {
    const { error } = await supabase.from('invoices').update(invData).eq('id', id);
    if (error) throw new Error(`Invoice save failed: ${error.message}. Run the migration SQL from Settings → SQL Setup.`);
    must(await supabase.from('invoice_items').delete().eq('invoice_id', id), 'Replacing invoice lines');
  } else {
    const { data, error } = await supabase.from('invoices').insert(invData).select().single();
    if (error) throw new Error(`Invoice save failed: ${error.message}. Run the migration SQL from Settings → SQL Setup.`);
    rid = data.id;
  }
  if (items?.length) {
    const rows = items.map(it => ({
      invoice_id: rid,
      description: it.description,
      hsn_code: it.hsn_code || null,
      quantity: Number(it.quantity),
      unit_price: Number(it.unit_price),
      discount_percent: Number(it.discount_percent || 0),
      tax_percent: Number(it.tax_percent || 0),
      taxable_amount: Number(it.taxable || 0),
      cgst_amount: Number(it.cgst || 0),
      sgst_amount: Number(it.sgst || 0),
      igst_amount: Number(it.igst || 0),
      amount: Number(it.lineTotal || 0),
      ...(it.ops_product_id ? { ops_product_id: it.ops_product_id } : {}),
    }));
    const { error } = await supabase.from('invoice_items').insert(rows);
    if (error) throw new Error(`Invoice items save failed: ${error.message}`);
  }

  // Purchase bills are accrual documents: book the supplier liability and
  // input GST when the bill is recorded. Payments later clear Accounts Payable.
  // Sales accounting is intentionally left unchanged here until the separate
  // sales accrual migration is enabled, so this phase does not double-count
  // existing sales revenue.
  if (inv.type === 'purchase' && inv.status === 'cancelled') {
    await deleteJournalsFor('purchase_bill', rid);
  } else if (inv.type === 'purchase') {
    await postPurchaseBillJournal({ ...inv, id: rid, subtotal: inv.subtotal, cgst_amount: inv.cgst_amount, sgst_amount: inv.sgst_amount, igst_amount: inv.igst_amount, total: inv.total, itc_eligible: inv.itc_eligible !== false });
  }
  return rid;
}

// ── Purchase Bill → Journal Entry ────────────────────────────────────────────
// Dr Raw Materials / Purchases (taxable + blocked ITC)
// Dr GST Input Credit (eligible GST)
//     Cr Accounts Payable (supplier bill total)
// RCM remains an explicit purchase-side exception and is not silently treated
// as normal supplier GST.
async function postPurchaseBillJournal(invRow) {
  if (!invRow?.business_id || !invRow?.id) return { skipped: true, skipReason: 'missing_invoice_identity' };

  const apAcct = await findAccount(invRow.business_id, 'Accounts Payable');
  const purchaseAcct = await findAccount(invRow.business_id, 'Raw Materials') || await findAccount(invRow.business_id, 'Cost of Goods Sold');
  if (!purchaseAcct || !apAcct) return { skipped: true, skipReason: 'account_not_found' };

  const gst = Number(invRow.cgst_amount || 0) + Number(invRow.sgst_amount || 0) + Number(invRow.igst_amount || 0);
  const subtotal = Number(invRow.subtotal || 0);
  const total = Number(invRow.total || subtotal + gst);
  const itcEligible = invRow.itc_eligible !== false;
  const eligibleCgst = itcEligible ? Number(invRow.cgst_amount || 0) : 0;
  const eligibleSgst = itcEligible ? Number(invRow.sgst_amount || 0) : 0;
  const eligibleIgst = itcEligible ? Number(invRow.igst_amount || 0) : 0;
  const eligibleGst = eligibleCgst + eligibleSgst + eligibleIgst;
  const blockedGst = gst - eligibleGst;
  const isRCM = !!invRow.reverse_charge;

  const [inputGeneric, inputCgst, inputSgst, inputIgst, rcmPayable] = await Promise.all([
    findAccount(invRow.business_id, 'GST Input Credit'),
    findAccount(invRow.business_id, 'Input CGST'),
    findAccount(invRow.business_id, 'Input SGST'),
    findAccount(invRow.business_id, 'Input IGST'),
    findAccount(invRow.business_id, 'GST Payable (RCM)'),
  ]);
  if (eligibleGst > 0 && !inputGeneric && !inputCgst && !inputSgst && !inputIgst) {
    return { skipped: true, skipReason: 'input_gst_account_not_found' };
  }
  if (isRCM && gst > 0 && !rcmPayable) return { skipped: true, skipReason: 'rcm_account_not_found' };

  const { data: existing } = await supabase.from('journal_entries')
    .select('id').eq('source', 'purchase_bill').eq('source_id', invRow.id).limit(1).maybeSingle();

  const entry = {
    business_id: invRow.business_id,
    entry_date: invRow.issue_date,
    reference: invRow.invoice_number || `PUR-${String(invRow.id).slice(0, 8)}`,
    description: `Purchase Bill${invRow.purchase_order_ref ? ` — PO ${invRow.purchase_order_ref}` : ''}`,
    narration: isRCM
      ? `Reverse charge${itcEligible ? ' — input GST eligible' : ` — ITC blocked${invRow.itc_ineligible_reason ? `: ${invRow.itc_ineligible_reason}` : ''}`}`
      : (itcEligible ? 'Supplier purchase bill — input GST eligible' : `ITC blocked${invRow.itc_ineligible_reason ? `: ${invRow.itc_ineligible_reason}` : ''}`),
    source: 'purchase_bill',
    source_id: invRow.id,
  };

  let journalId = existing?.id;
  if (journalId) {
    const { error } = await supabase.from('journal_entries').update(entry).eq('id', journalId);
    if (error) return { journalId, skipped: true, skipReason: error.message };
    await supabase.from('journal_lines').delete().eq('journal_id', journalId);
  } else {
    const { data, error } = await supabase.from('journal_entries').insert(entry).select().single();
    if (error) return { journalId: null, skipped: true, skipReason: error.message };
    journalId = data.id;
  }

  const lines = [];
  // Blocked GST becomes part of the purchase cost.
  const purchaseDebit = subtotal + blockedGst;
  if (purchaseDebit > 0) lines.push({ journal_id: journalId, account_id: purchaseAcct.id, type: 'debit', amount: purchaseDebit, narration: 'Purchase / raw materials' });

  if (eligibleCgst > 0) lines.push({ journal_id: journalId, account_id: (inputCgst || inputGeneric).id, type: 'debit', amount: eligibleCgst, narration: 'Input CGST' });
  if (eligibleSgst > 0) lines.push({ journal_id: journalId, account_id: (inputSgst || inputGeneric).id, type: 'debit', amount: eligibleSgst, narration: 'Input SGST' });
  if (eligibleIgst > 0) lines.push({ journal_id: journalId, account_id: (inputIgst || inputGeneric).id, type: 'debit', amount: eligibleIgst, narration: 'Input IGST' });

  if (isRCM && gst > 0) {
    // Under RCM the supplier payable remains taxable value; GST is self-assessed
    // as a liability. Eligible ITC is booked separately above.
    lines.push({ journal_id: journalId, account_id: rcmPayable.id, type: 'credit', amount: gst, narration: 'RCM GST payable' });
    if (subtotal > 0) lines.push({ journal_id: journalId, account_id: apAcct.id, type: 'credit', amount: subtotal, narration: 'Supplier payable' });
  } else if (total > 0) {
    lines.push({ journal_id: journalId, account_id: apAcct.id, type: 'credit', amount: total, narration: 'Supplier payable' });
  }

  const debitTotal = lines.filter(l => l.type === 'debit').reduce((s, l) => s + Number(l.amount), 0);
  const creditTotal = lines.filter(l => l.type === 'credit').reduce((s, l) => s + Number(l.amount), 0);
  if (Math.abs(debitTotal - creditTotal) > 0.01) return { journalId, skipped: true, skipReason: 'journal_not_balanced' };

  const { error: lineErr } = await supabase.from('journal_lines').insert(lines);
  if (lineErr) return { journalId, skipped: true, skipReason: lineErr.message };
  await supabase.from('invoices').update({ journal_posted: true }).eq('id', invRow.id);
  return { journalId, skipped: false };
}

export async function repostPurchaseBillJournal(invRow) {
  return postPurchaseBillJournal(invRow);
}

export async function getInvoiceItems(invoiceId) {
  const { data } = await supabase.from('invoice_items').select('*').eq('invoice_id', invoiceId);
  return data || [];
}

export async function updateInvoiceStatus(id, status) {
  must(await supabase.from('invoices').update({ status }).eq('id', id), 'Invoice status update');
}

// Generic header update (proforma conversion, renumbering). Throws on error so
// e.g. a duplicate invoice number is reported instead of silently ignored.
export async function updateInvoice(id, patch) {
  must(await supabase.from('invoices').update(patch).eq('id', id), 'Invoice update');
}

// Mark one or more invoices as GST-filed (or un-mark them). `period` is the
// GSTR-1 return period they were filed under, e.g. "2026-07" — optional,
// mainly useful when bulk-marking a whole month from the GSTR-1 screen.
export async function markGSTFiled(ids, filed = true, period = null) {
  if (!ids?.length) return;
  const payload = filed
    ? { gst_filed: true, gst_filed_at: new Date().toISOString(), gst_filed_period: period }
    : { gst_filed: false, gst_filed_at: null, gst_filed_period: null };
  const { error } = await supabase.from('invoices').update(payload).in('id', ids);
  if (error) throw new Error(`GST filed update failed: ${error.message}`);
}

// Hard delete — only ever safe for an invoice that was never sent/filed
// (Invoices.jsx guards this). Once an invoice has been shared with a
// customer or marked GST-filed, records must be retained (Sec 35 CGST
// Act / Rule 56) — use cancelInvoice() instead, which keeps the row and
// its number but marks it void.
export async function deleteInvoice(id) {
  // Payments cascade with the invoice, so collect them first to clear their journals.
  const pays = must(await supabase.from('payments').select('id').eq('invoice_id', id), 'Loading invoice payments') || [];
  await deleteJournalsFor('payment', pays.map(p => p.id));
  await deleteJournalsFor('purchase_bill', id);
  const { data: row } = await supabase.from('invoices').select('attachment_path').eq('id', id).maybeSingle();
  // The database also removes them with the invoice; doing it here doesn't depend on that.
  if (pays.length) must(await supabase.from('payments').delete().in('id', pays.map(p => p.id)), 'Deleting the invoice\'s payments');
  must(await supabase.from('invoices').delete().eq('id', id), 'Invoice delete');
  // the supplier's bill file, if one was attached (best effort)
  if (row?.attachment_path) { try { await supabase.storage.from('expense-attachments').remove([row.attachment_path]); } catch (_) { /* keep going */ } }
}

export async function cancelInvoice(id) {
  const { error } = await supabase.from('invoices').update({ status: 'cancelled' }).eq('id', id);
  if (error) throw new Error(`Cancel failed: ${error.message}`);
  // A cancelled purchase bill no longer owes the supplier anything.
  await deleteJournalsFor('purchase_bill', id);
}

// ── Payments ───────────────────────────────────────────────────────────────────
export async function savePayment(data) {
  const { error } = await supabase.from('payments').insert(data);
  if (error) throw error;
}
export async function deletePayment(id) {
  await deleteJournalsFor('payment', id);
  must(await supabase.from('payments').delete().eq('id', id), 'Payment delete');
}

// Auto-post a payment → journal entry. Revenue/cost is recognized here, at
// COLLECTION time — not when the invoice is raised — since a payment can
// trail the invoice by weeks and often arrives as a partial/advance amount;
// each payment recognizes exactly the amount actually received, whether
// that's a 50% advance or the final balance. Handles both directions:
//   - Sale invoice payment (customer pays us): Dr Bank Account / Cr Sales Revenue
//   - Purchase invoice payment (we pay a vendor bill): Dr Cost of Goods Sold / Cr Bank Account
// `invoice_type` on the incoming data tells us which; defaults to 'sale' since
// that's the only case Bulk Payment ever sends (it already filters to sale
// invoices only) and it's the more common case for the invoice payment modal.
// Bank-imported payments already get their journal entry from
// saveBankTxnWithJournal, so BankImport.jsx deliberately keeps calling the
// plain savePayment() above to avoid double-posting the same money in.
// Shared by savePaymentWithJournal (new payment) and repostPaymentJournal
// (retroactively posting an existing payment row that never got a journal —
// see JournalHealthView). Never throws; always returns a skipped/skipReason
// result so a batch re-post can continue past individual failures.
async function postPaymentJournal(payRow, isPurchase, { absorb = true } = {}) {
  if (!payRow.business_id) return { journalId: null, skipped: true, skipReason: 'no_business_id' };

  const bankAcct = await settlementAccount(payRow.business_id, payRow.method);
  const otherAcct = isPurchase
    ? await findAccount(payRow.business_id, 'Accounts Payable')
    : await findAccount(payRow.business_id, 'Sales Revenue');
  if (!bankAcct || !otherAcct) return { journalId: null, skipped: true, skipReason: 'account_not_found' };

  const { data: jnl, error: je } = await supabase.from('journal_entries').insert({
    business_id: payRow.business_id,
    entry_date: payRow.payment_date,
    reference: payRow.reference || `PAY-${payRow.id.slice(0, 8)}`,
    description: isPurchase ? `Bill payment${payRow.method ? ' — ' + payRow.method : ''}` : `Payment received${payRow.method ? ' — ' + payRow.method : ''}`,
    narration: payRow.notes || '',
    source: 'payment',
    source_id: payRow.id,
  }).select().single();
  if (je) return { journalId: null, skipped: true, skipReason: je.message };

  const lines = isPurchase
    ? [
        { journal_id: jnl.id, account_id: otherAcct.id, type: 'debit', amount: Number(payRow.amount), narration: payRow.method || 'Bill payment' },
        { journal_id: jnl.id, account_id: bankAcct.id, type: 'credit', amount: Number(payRow.amount), narration: payRow.method || 'Bill payment' },
      ]
    : [
        { journal_id: jnl.id, account_id: bankAcct.id, type: 'debit', amount: Number(payRow.amount), narration: payRow.method || 'Payment received' },
        { journal_id: jnl.id, account_id: otherAcct.id, type: 'credit', amount: Number(payRow.amount), narration: payRow.method || 'Payment received' },
      ];
  const { error: lErr } = await supabase.from('journal_lines').insert(lines);
  if (lErr) return { journalId: jnl.id, skipped: true, skipReason: lErr.message };

  const absorbed = absorb ? await absorbBankImport(jnl.id) : null;
  return { journalId: jnl.id, skipped: false, absorbed };
}

// absorb: false when the caller links this payment to a specific bank row itself (Bank Receipts),
// so it must not also be matched to some other bank row of the same amount.
export async function savePaymentWithJournal(data, { absorb = true } = {}) {
  const isPurchase = data.invoice_type === 'purchase';
  const { invoice_type, ...payRecord } = data; // invoice_type isn't a real payments column
  const { data: payRow, error } = await supabase.from('payments').insert(payRecord).select().single();
  if (error) throw error;

  const result = await postPaymentJournal(payRow, isPurchase, { absorb });
  return { id: payRow.id, ...result };
}

// ── Never book the same bank money twice ──────────────────────────────────────
// All three use database functions from sql/migrations/006_bank_no_double.sql. Until that has
// been run they quietly do nothing, so the app behaves exactly as before.
let noDoubleReady = true;
const missingFn = (error) => /function .* does not exist|Could not find the function|PGRST202|42883/i.test(`${error?.message} ${error?.code}`);

// Before a bank row gets its own journal entry: link it to your entry for the same money, if any.
export async function matchBankTxn(txnId) {
  if (!noDoubleReady || !txnId) return null;
  const { data, error } = await supabase.rpc('match_bank_txn', { p_txn_id: txnId });
  if (error) { if (missingFn(error)) noDoubleReady = false; else console.warn('match_bank_txn', error); return null; }
  return data || null;
}

// After you save a JV / expense / payment: if a bank import already booked that money,
// point the bank row at your entry and remove the import's copy.
export async function absorbBankImport(journalId) {
  if (!noDoubleReady || !journalId) return null;
  const { data, error } = await supabase.rpc('absorb_bank_import', { p_journal_id: journalId });
  if (error) { if (missingFn(error)) noDoubleReady = false; else console.warn('absorb_bank_import', error); return null; }
  return data || null;
}

// Journal Health "Same payment entered twice?": you checked a pair and both are real.
export async function markNotDouble(journalA, journalB, note = null) {
  const [a, b] = [journalA, journalB].sort();
  const { error } = await supabase.from('reviewed_doubles').upsert({ journal_a: a, journal_b: b, note }, { onConflict: 'journal_a,journal_b' });
  if (error) throw new Error(/does not exist|schema cache|could not find/i.test(error.message)
    ? 'Run sql/migrations/007_reviewed_doubles.sql in Supabase first.' : error.message);
}

// Delete a payment and put its invoice's status right again (same rule as the Payments screen).
export async function deletePaymentAndRecalc(payment, invoices, payments) {
  await deletePayment(payment.id);
  const inv = invoices.find(i => i.id === payment.invoice_id);
  if (inv && !['proforma', 'cancelled', 'draft'].includes(inv.status)) {
    const remaining = payments.filter(p => p.id !== payment.id && p.invoice_id === inv.id);
    const due = invoiceDue(inv, remaining);
    const status = remaining.length === 0 ? 'sent' : due <= 0.01 ? 'paid' : 'partially_paid';
    if (status !== inv.status) await updateInvoiceStatus(inv.id, status);
  }
}

// Journal Health "Fix": keep your entry, remove the bank import's copy, link the bank row.
export async function linkBankTxnToEntry(txnId, journalId) {
  const { data, error } = await supabase.rpc('link_bank_txn', { p_txn_id: txnId, p_journal_id: journalId });
  if (error) throw new Error(missingFn(error) ? 'Run sql/migrations/006_bank_no_double.sql in Supabase first.' : error.message);
  return data;
}

// ── Bank credit <-> payment links ──────────────────────────────────────────────
// Links only TAG existing records (see sql/migrations/002_bank_txn_links.sql). They never create
// or change journal entries. The one exception is recordReceiptFromBank below, which creates the
// payment that was missing — using the same two code paths the app already uses for payments.
export const AUTO_IMPORT_NOTE = 'Auto-imported from bank statement';

export async function addBankLinks(rows) {
  if (!rows?.length) return [];
  const { data, error } = await supabase.from('bank_txn_links').insert(rows).select();
  if (error) throw error;
  return data || [];
}
export async function deleteBankLink(id) {
  const { error } = await supabase.from('bank_txn_links').delete().eq('id', id);
  if (error) throw error;
}
export async function dismissBankCredit(id, dismissed, note = null) {
  const { error } = await supabase.from('bank_transactions')
    .update({ link_dismissed: !!dismissed, link_note: dismissed ? (note || null) : null, pending_link: false }).eq('id', id);
  if (error) throw new Error(`${error.message} — run sql/migrations/002_bank_txn_links.sql in Supabase first.`);
}

// A bank credit has no payment recorded yet: create one against the invoice / proforma and link it.
//   hasJournal = the bank row already has its own journal entry (source 'bank_import').
//     true  -> payment is saved WITHOUT a journal entry (the bank entry already booked the money;
//              exactly what the statement import does), and tagged so Journal Health knows.
//     false -> payment is saved the normal way, with its Dr Bank / Cr Sales Revenue entry.
// Invoice status: a normal invoice becomes partially_paid / paid. A proforma stays a proforma —
// converting it to a tax invoice is still done from the Proforma screen.
// A bank row linked to purchase bill(s) whose Bank-page entry debits an expense: move what was linked
// onto Accounts Payable (see lib/billLinkCheck.js). Only moves what's still missing, so it's safe to repeat.
export async function fixBillLinkEntry(txnId, bizId) {
  const { data: entry } = await supabase.from('journal_entries').select('*').eq('source', 'bank_import').eq('source_id', txnId).limit(1).maybeSingle();
  if (!entry) return { moved: 0, reason: 'no_bank_entry' };
  const ap = await findAccount(bizId || entry.business_id, 'Accounts Payable');
  if (!ap) return { moved: 0, reason: 'no_accounts_payable' };
  const { data: links } = await supabase.from('bank_txn_links').select('amount, payment_id').eq('bank_txn_id', txnId);
  const payIds = (links || []).map(l => l.payment_id);
  if (!payIds.length) return { moved: 0, reason: 'not_linked' };
  const { data: pays } = await supabase.from('payments').select('id, invoice_id').in('id', payIds);
  const invIds = [...new Set((pays || []).map(p => p.invoice_id).filter(Boolean))];
  const { data: invs } = invIds.length ? await supabase.from('invoices').select('id, type').in('id', invIds) : { data: [] };
  const { data: own } = await supabase.from('journal_entries').select('source_id').eq('source', 'payment').in('source_id', payIds);
  const purchase = new Set((invs || []).filter(i => i.type === 'purchase').map(i => i.id));
  const hasOwn = new Set((own || []).map(e => e.source_id));
  const payInv = new Map((pays || []).map(p => [p.id, p.invoice_id]));
  const linked = (links || []).filter(l => purchase.has(payInv.get(l.payment_id)) && !hasOwn.has(l.payment_id)).reduce((s, l) => s + Number(l.amount || 0), 0);
  const { data: lines } = await supabase.from('journal_lines').select('*').eq('journal_id', entry.id);
  const apDebit = (lines || []).filter(l => l.type === 'debit' && l.account_id === ap.id).reduce((s, l) => s + Number(l.amount || 0), 0);
  let short = Math.round((linked - apDebit) * 100) / 100;
  if (short <= 0.005) return { moved: 0, reason: 'already_on_payable' };
  const from = (lines || []).filter(l => l.type === 'debit' && l.account_id !== ap.id).sort((a, b) => Number(b.amount) - Number(a.amount))[0];
  if (!from) return { moved: 0, reason: 'nothing_to_move' };
  const move = Math.min(short, Number(from.amount));
  if (Math.abs(Number(from.amount) - move) < 0.005) {
    must(await supabase.from('journal_lines').update({ account_id: ap.id }).eq('id', from.id), 'Moving the bank entry to Accounts Payable');
  } else {
    must(await supabase.from('journal_lines').update({ amount: Math.round((Number(from.amount) - move) * 100) / 100 }).eq('id', from.id), 'Moving the bank entry to Accounts Payable');
    must(await supabase.from('journal_lines').insert({ journal_id: entry.id, account_id: ap.id, type: 'debit', amount: move, narration: 'Paid against purchase bill' }), 'Moving the bank entry to Accounts Payable');
  }
  return { moved: move };
}

// ── Fix a wrong payment on an invoice / bill ───────────────────────────────────
// Status from what's actually saved: paid / partly paid / back to 'sent' when nothing is left.
async function recalcInvoiceStatus(invoiceId) {
  const { data: inv } = await supabase.from('invoices').select('*').eq('id', invoiceId).maybeSingle();
  if (!inv || ['proforma', 'cancelled', 'draft'].includes(inv.status)) return;
  const { data: pays } = await supabase.from('payments').select('amount').eq('invoice_id', invoiceId);
  const paid = (pays || []).reduce((t, p) => t + Number(p.amount || 0), 0);
  const status = !(pays || []).length ? 'sent' : paid >= Number(inv.total) - 0.01 ? 'paid' : 'partially_paid';
  if (status !== inv.status) await updateInvoiceStatus(inv.id, status);
}

// After a bill payment is unlinked from a bank row: undo what linking did to that row's Bank-page entry.
//  • entry only pays bills (Accounts Payable) and nothing is linked any more → entry removed, row back to waiting
//  • otherwise the amount no longer linked moves back from Accounts Payable to the entry's other debit line
//    (or Raw Materials if there is none)
//  • row had no entry of its own (the payment carried it) → row back to waiting on the Bank page
async function releaseBankRow(txnId, bizId) {
  const { data: rest } = await supabase.from('bank_txn_links').select('amount, payment_id').eq('bank_txn_id', txnId);
  const { data: entry } = await supabase.from('journal_entries').select('*').eq('source', 'bank_import').eq('source_id', txnId).limit(1).maybeSingle();
  if (!entry) {
    if (!(rest || []).length) await supabase.from('bank_transactions').update({ pending_link: true, journal_posted: false }).eq('id', txnId);
    return { back: !(rest || []).length };
  }
  const ap = await findAccount(bizId || entry.business_id, 'Accounts Payable');
  const { data: lines } = await supabase.from('journal_lines').select('*').eq('journal_id', entry.id);
  const apLines = (lines || []).filter(l => ap && l.account_id === ap.id && l.type === 'debit');
  const apDebit = apLines.reduce((t, l) => t + Number(l.amount || 0), 0);
  if (!apDebit) return { back: false };
  // what is still linked to purchase bills without their own payment entry
  let stillLinked = 0;
  const payIds = (rest || []).map(l => l.payment_id);
  if (payIds.length) {
    const { data: pays } = await supabase.from('payments').select('id, invoice_id').in('id', payIds);
    const invIds = [...new Set((pays || []).map(p => p.invoice_id).filter(Boolean))];
    const { data: invs } = invIds.length ? await supabase.from('invoices').select('id, type').in('id', invIds) : { data: [] };
    const { data: own } = await supabase.from('journal_entries').select('source_id').eq('source', 'payment').in('source_id', payIds);
    const purchase = new Set((invs || []).filter(i => i.type === 'purchase').map(i => i.id));
    const hasOwn = new Set((own || []).map(e => e.source_id));
    const payInv = new Map((pays || []).map(p => [p.id, p.invoice_id]));
    stillLinked = (rest || []).filter(l => purchase.has(payInv.get(l.payment_id)) && !hasOwn.has(l.payment_id)).reduce((t, l) => t + Number(l.amount || 0), 0);
  }
  let excess = Math.round((apDebit - stillLinked) * 100) / 100;
  if (excess <= 0.005) return { back: false };
  const others = (lines || []).filter(l => l.type === 'debit' && !(ap && l.account_id === ap.id));
  if (!others.length && stillLinked <= 0.005) {
    await deleteJournal(entry.id);
    await supabase.from('bank_transactions').update({ pending_link: true, journal_posted: false }).eq('id', txnId);
    return { back: true };
  }
  // shrink the Accounts Payable line(s) by the excess …
  for (const l of apLines.sort((a, b) => Number(a.amount) - Number(b.amount))) {
    if (excess <= 0.005) break;
    const take = Math.min(excess, Number(l.amount));
    if (Math.abs(Number(l.amount) - take) < 0.005) must(await supabase.from('journal_lines').delete().eq('id', l.id), 'Releasing the bank entry');
    else must(await supabase.from('journal_lines').update({ amount: Math.round((Number(l.amount) - take) * 100) / 100 }).eq('id', l.id), 'Releasing the bank entry');
    excess = Math.round((excess - take) * 100) / 100;
  }
  // … and give it back to where it was booked
  const back = Math.round((apDebit - stillLinked) * 100) / 100;
  const to = others.sort((a, b) => Number(b.amount) - Number(a.amount))[0];
  if (to) must(await supabase.from('journal_lines').update({ amount: Math.round((Number(to.amount) + back) * 100) / 100 }).eq('id', to.id), 'Releasing the bank entry');
  else {
    const rm = await findAccount(bizId || entry.business_id, 'Raw Materials');
    if (rm) must(await supabase.from('journal_lines').insert({ journal_id: entry.id, account_id: rm.id, type: 'debit', amount: back, narration: 'No longer linked to a bill' }), 'Releasing the bank entry');
  }
  return { back: false };
}

// Remove a payment from an invoice / bill: its own journal entry goes, links to bank rows are removed and
// those rows are released (see releaseBankRow), and the invoice's status is worked out again.
export async function removeInvoicePayment(payment) {
  const { data: links } = await supabase.from('bank_txn_links').select('id, bank_txn_id').eq('payment_id', payment.id);
  if ((links || []).length) must(await supabase.from('bank_txn_links').delete().eq('payment_id', payment.id), 'Removing the bank link');
  await deletePayment(payment.id);
  const { data: inv } = await supabase.from('invoices').select('business_id').eq('id', payment.invoice_id).maybeSingle();
  let released = 0;
  for (const l of links || []) { const r = await releaseBankRow(l.bank_txn_id, inv?.business_id); if (r.back) released++; }
  if (payment.invoice_id) await recalcInvoiceStatus(payment.invoice_id);
  return { unlinked: (links || []).length, released };
}

// Change a payment typed in by hand: amount / date / method / reference. Its journal entry is redone.
export async function updateInvoicePayment(payment, patch, invoices) {
  const upd = {};
  for (const k of ['amount', 'payment_date', 'method', 'reference', 'notes']) if (k in patch) upd[k] = patch[k];
  if ('amount' in upd) { upd.amount = Math.round(Number(upd.amount) * 100) / 100; if (!(upd.amount > 0)) throw new Error('Amount must be more than zero.'); }
  must(await supabase.from('payments').update(upd).eq('id', payment.id), 'Payment update');
  const { data: own } = await supabase.from('journal_entries').select('id').eq('source', 'payment').eq('source_id', payment.id).limit(1);
  if ((own || []).length) {
    await deleteJournalsFor('payment', payment.id);
    await repostPaymentJournal({ ...payment, ...upd }, invoices);
  }
  if (payment.invoice_id) await recalcInvoiceStatus(payment.invoice_id);
}

// Change how much of a bank row a linked payment uses: unlink it, then link the new amount again.
export async function relinkInvoicePayment(payment, newAmount, invoice) {
  const { data: link } = await supabase.from('bank_txn_links').select('bank_txn_id').eq('payment_id', payment.id).limit(1).maybeSingle();
  if (!link) throw new Error('This payment isn\'t linked to a bank row.');
  const { data: txn } = await supabase.from('bank_transactions').select('*').eq('id', link.bank_txn_id).single();
  const { data: others } = await supabase.from('bank_txn_links').select('amount, payment_id').eq('bank_txn_id', txn.id);
  const usedElsewhere = (others || []).filter(l => l.payment_id !== payment.id).reduce((t, l) => t + Number(l.amount || 0), 0);
  const room = Math.round((Number(txn.amount) - usedElsewhere) * 100) / 100;
  const amt = Math.round(Number(newAmount) * 100) / 100;
  if (!(amt > 0)) throw new Error('Amount must be more than zero.');
  if (amt > room + 0.005) throw new Error(`Only ${room.toFixed(2)} of that bank payment is free to link.`);
  await removeInvoicePayment(payment);
  const { data: entry } = await supabase.from('journal_entries').select('id').eq('source', 'bank_import').eq('source_id', txn.id).limit(1);
  const { data: inv } = await supabase.from('invoices').select('*').eq('id', invoice.id).single();
  const { data: pays } = await supabase.from('payments').select('*').eq('invoice_id', invoice.id);
  return recordReceiptFromBank({ txn, invoice: inv, amount: amt, hasJournal: !!(entry || []).length, allPayments: pays || [] });
}

export async function recordReceiptFromBank({ txn, invoice, amount, hasJournal, allPayments = [] }) {
  const amt = Math.round(Number(amount) * 100) / 100;
  if (!(amt > 0)) throw new Error('Enter an amount greater than zero.');
  const rec = {
    invoice_id: invoice.id, business_id: invoice.business_id, party_id: invoice.party_id || null,
    amount: amt, payment_date: txn.txn_date || txn.date, method: payModeFromNarration(txn.description),
    reference: txn.reference || '',
    notes: hasJournal ? AUTO_IMPORT_NOTE : 'Linked from bank statement',
  };
  // A payment made by an earlier Link press whose link didn't save (e.g. blocked by the database):
  // same bill, amount and date, made from the bank, and not linked to anything. Reuse it, so
  // pressing Link again doesn't record the payment twice.
  let payment = null;
  {
    const { data: cands } = await supabase.from('payments').select('*')
      .eq('invoice_id', invoice.id).eq('payment_date', rec.payment_date).in('notes', [AUTO_IMPORT_NOTE, 'Linked from bank statement']);
    for (const c of cands || []) {
      if (Math.abs(Number(c.amount) - amt) > 0.005) continue;
      const { data: l } = await supabase.from('bank_txn_links').select('id').eq('payment_id', c.id).limit(1);
      if (!l || !l.length) { payment = c; break; }
    }
  }
  const reused = !!payment;
  if (payment) { /* already recorded */ }
  else if (hasJournal) {
    const { data, error } = await supabase.from('payments').insert(rec).select().single();
    if (error) throw error;
    payment = data;
  } else {
    const res = await savePaymentWithJournal({ ...rec, invoice_type: invoice.type }, { absorb: false });
    const { data, error } = await supabase.from('payments').select('*').eq('id', res.id).single();
    if (error) throw error;
    payment = data;
  }
  let link;
  try {
    [link] = await addBankLinks([{ bank_txn_id: txn.id, payment_id: payment.id, amount: amt, source: 'created' }]);
  } catch (e) {
    throw new Error(`The payment was saved but couldn't be linked to the bank row (${e.message}). Once that's fixed, press Link again: it reuses this payment instead of recording it twice.`);
  }
  // A linked row is settled: it no longer waits on the Bank page.
  await supabase.from('bank_transactions').update({ pending_link: false }).eq('id', txn.id);
  // The bank row was already booked on the Bank page (no payment entry of its own here): make sure that
  // entry pays off the bill (Accounts Payable) rather than counting the purchase as an expense again.
  if (invoice.type === 'purchase' && hasJournal) {
    try { await fixBillLinkEntry(txn.id, invoice.business_id); } catch (e) { console.warn('fixBillLinkEntry', e); }
  }
  if (invoice.status !== 'proforma') {
    const already = allPayments.filter(p => p.invoice_id === invoice.id && !(reused && p.id === payment.id)).reduce((t, p) => t + Number(p.amount), 0);
    await updateInvoiceStatus(invoice.id, already + amt >= Number(invoice.total) - 0.01 ? 'paid' : 'partially_paid');
  }
  return { payment, link };
}

// Retroactively post a journal entry for a payment that was saved without one
// (e.g. account wasn't set up yet at the time, or it predates the JE-lines
// column-name fix). `invoices` is the loaded invoice list, used to figure out
// whether this was a sale or purchase payment via the linked invoice's type.
export async function repostPaymentJournal(payRow, invoices) {
  const inv = (invoices || []).find(i => i.id === payRow.invoice_id);
  const isPurchase = inv?.type === 'purchase';
  const result = await postPaymentJournal(payRow, isPurchase);
  return { id: payRow.id, ...result };
}

// ── Journal ────────────────────────────────────────────────────────────────────
export async function saveJournal(entry, lines, id) {
  if (id) {
    // Edit mode: update the entry header, then replace all its lines wholesale
    // (simplest way to keep debit/credit totals consistent after edits).
    const { error } = await supabase.from('journal_entries').update(entry).eq('id', id);
    if (error) throw error;
    const { error: delErr } = await supabase.from('journal_lines').delete().eq('journal_id', id);
    if (delErr) throw delErr;
    const rows = lines.map(l => ({ ...l, journal_id: id }));
    const { error: e2 } = await supabase.from('journal_lines').insert(rows);
    if (e2) throw e2;
    return id;
  }
  const { data, error } = await supabase.from('journal_entries').insert(entry).select().single();
  if (error) throw error;
  const jid = data.id;
  const rows = lines.map(l => ({ ...l, journal_id: jid }));
  const { error: e2 } = await supabase.from('journal_lines').insert(rows);
  if (e2) throw e2;
  if (entry.source !== 'reversal') await absorbBankImport(jid);
  return jid;
}
export async function deleteJournal(id) {
  must(await supabase.from('journal_lines').delete().eq('journal_id', id), 'Journal lines delete');
  must(await supabase.from('journal_entries').delete().eq('id', id), 'Journal delete');
}

// ── Credit Notes ───────────────────────────────────────────────────────────────
const CN_COLS = [
  'business_id','invoice_id','party_id','cn_number','cn_date','reason','notes',
  'subtotal','cgst_amount','sgst_amount','igst_amount','tax_amount','total',
  'is_interstate','status','note_type',
];

export async function saveCreditNote(cn, items) {
  const payload = Object.fromEntries(Object.entries(cn).filter(([k]) => CN_COLS.includes(k)));
  const { data, error } = await supabase.from('credit_notes').insert(payload).select().single();
  if (error) throw new Error(`Credit note save failed: ${error.message}. Run the compliance migration from Settings → SQL Setup.`);
  const cnId = data.id;
  if (items?.length) {
    const rows = items.map(i => ({ ...i, credit_note_id: cnId }));
    const { error: itemError } = await supabase.from('credit_note_items').insert(rows);
    if (itemError) throw new Error(`Credit note items save failed: ${itemError.message}`);
  }
  return cnId;
}
export async function getCreditNoteItems(cnId) {
  const { data } = await supabase.from('credit_note_items').select('*').eq('credit_note_id', cnId);
  return data || [];
}

// ── Debit Notes ────────────────────────────────────────────────────────────────
export async function saveDebitNote(dn, items) {
  const payload = {
    business_id: dn.business_id,
    invoice_id: dn.invoice_id || null,
    party_id: dn.party_id,
    dn_number: dn.dn_number,
    dn_date: dn.dn_date,
    reason: dn.reason || null,
    notes: dn.notes || null,
    subtotal: Number(dn.subtotal || 0),
    cgst_amount: Number(dn.cgst_amount || 0),
    sgst_amount: Number(dn.sgst_amount || 0),
    igst_amount: Number(dn.igst_amount || 0),
    tax_amount: Number(dn.tax_amount || 0),
    total: Number(dn.total || 0),
    is_interstate: Boolean(dn.is_interstate),
    status: dn.status || 'issued',
  };
  const { data, error } = await supabase.from('debit_notes').insert(payload).select().single();
  if (error) throw new Error(`Debit note save failed: ${error.message}. Run the Debit Note migration from Settings → SQL Setup.`);
  const dnId = data.id;
  if (items?.length) {
    const rows = items.map(i => ({
      debit_note_id: dnId,
      description: i.description,
      hsn_code: i.hsn_code || null,
      quantity: Number(i.quantity || 0),
      unit_price: Number(i.unit_price || 0),
      tax_percent: Number(i.tax_percent || 0),
      taxable_amount: Number(i.taxable || i.taxable_amount || 0),
      cgst_amount: Number(i.cgst || i.cgst_amount || 0),
      sgst_amount: Number(i.sgst || i.sgst_amount || 0),
      igst_amount: Number(i.igst || i.igst_amount || 0),
      tax_amount: Number(i.tax || 0),
      amount: Number(i.lineTotal || i.amount || 0),
    }));
    const { error: itemError } = await supabase.from('debit_note_items').insert(rows);
    if (itemError) throw new Error(`Debit note items save failed: ${itemError.message}`);
  }
  return dnId;
}

export async function getDebitNoteItems(dnId) {
  const { data, error } = await supabase.from('debit_note_items').select('*').eq('debit_note_id', dnId).order('id');
  if (error) throw error;
  return data || [];
}

// ── Expenses ───────────────────────────────────────────────────────────────────
export async function saveExpense(data) {
  const { error } = await supabase.from('expenses').insert({ ...data, vendor_id: data.vendor_id || null });
  if (error) throw error;
}
export async function deleteExpense(id, attachmentPath, billPath) {
  await deleteJournalsFor('expense', id);
  must(await supabase.from('expenses').delete().eq('id', id), 'Expense delete');
  for (const p of [attachmentPath, billPath].filter(Boolean)) {
    try { await deleteExpenseAttachment(p); } catch (_) { /* file cleanup is best-effort */ }
  }
}

// Upload a bill/receipt file for an expense. Path is namespaced by business
// so files from different businesses never collide, with a timestamp prefix
// so re-uploading a same-named file doesn't overwrite the original.
export async function uploadExpenseAttachment(file, businessId) {
  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
  const path = `${businessId}/${Date.now()}_${safeName}`;
  const { error } = await supabase.storage.from('expense-attachments').upload(path, file);
  if (error) throw error;
  return path;
}

// Bucket is private, so viewing an attachment goes through a short-lived
// signed URL generated on demand rather than a permanent public link.
export async function getExpenseAttachmentUrl(path) {
  const { data, error } = await supabase.storage.from('expense-attachments').createSignedUrl(path, 3600);
  if (error) throw error;
  return data.signedUrl;
}

export async function deleteExpenseAttachment(path) {
  if (!path) return;
  await supabase.storage.from('expense-attachments').remove([path]);
}

// Auto-post expense → journal entry
async function findAccount(bizId, nameLike) {
  const { data } = await supabase.from('accounts')
    .select('*').eq('business_id', bizId).ilike('name', `%${nameLike}%`).limit(1);
  return data?.[0] || null;
}

// Which ledger a payment settles through. Cash payments hit "Cash in Hand";
// everything else (UPI/NEFT/RTGS/IMPS/Cheque/Other) hits "Bank Account".
// Cash deliberately does NOT fall back to the bank ledger when the account is
// missing — that would silently corrupt bank reconciliation. It returns null
// so the caller reports account_not_found and JournalHealth can re-post later.
async function settlementAccount(bizId, method) {
  if (method === 'Cash') return await findAccount(bizId, 'Cash in Hand');
  return await findAccount(bizId, 'Bank Account');
}

export const CATEGORY_ACCOUNT_MAP = {
  'Raw Materials': 'Raw Materials',
  'Job work': 'Job Work',
  'Wages & Salaries': 'Wages',
  'Rent': 'Rent',
  'Utilities': 'Utilities',
  'Shipping & Freight': 'Shipping',
  'Marketing': 'Marketing',
  'Software': 'Software',
  'Travel': 'Travel',
  'Printing & Packaging': 'Miscellaneous',
  'Equipment': 'Fixed Assets',
  'Miscellaneous': 'Miscellaneous',
};

// Shared by saveExpenseWithJournal (new expense) and repostExpenseJournal
// (retroactively posting an existing expense row). Never throws. Only
// updates expenses.journal_posted to true once the journal entry AND its
// lines have both actually landed — previously the flag was set at insert
// time regardless of what happened afterward, so it could say "posted" for
// an expense with no journal entry at all.
async function postExpenseJournal(expRow) {
  const acctName = CATEGORY_ACCOUNT_MAP[expRow.category] || 'Miscellaneous';
  const expAcct = await findAccount(expRow.business_id, acctName);
  const cashAcct = expRow.method === 'Cash'
    ? await findAccount(expRow.business_id, 'Cash in Hand')
    : (await findAccount(expRow.business_id, 'Bank Account') || await findAccount(expRow.business_id, 'Cash in Hand'));
  if (!expAcct || !cashAcct) return { journalId: null, skipped: true, skipReason: 'account_not_found' };

  const { data: jnl, error: je } = await supabase.from('journal_entries').insert({
    business_id: expRow.business_id,
    entry_date: expRow.expense_date,
    reference: expRow.reference || `EXP-${expRow.id.slice(0, 8)}`,
    description: `${expRow.category}${expRow.description ? ' — ' + expRow.description : ''}`,
    narration: expRow.description || '',
    source: 'expense',
    source_id: expRow.id,
  }).select().single();
  if (je) return { journalId: null, skipped: true, skipReason: je.message };

  const { error: lErr } = await supabase.from('journal_lines').insert([
    { journal_id: jnl.id, account_id: expAcct.id, type: 'debit', amount: Number(expRow.amount), narration: expRow.category },
    { journal_id: jnl.id, account_id: cashAcct.id, type: 'credit', amount: Number(expRow.amount), narration: expRow.method || 'Payment' },
  ]);
  if (lErr) return { journalId: jnl.id, skipped: true, skipReason: lErr.message };

  // Only now, with the entry and both lines confirmed written, mark it posted.
  await supabase.from('expenses').update({ journal_posted: true }).eq('id', expRow.id);
  const absorbed = await absorbBankImport(jnl.id);
  return { journalId: jnl.id, skipped: false, absorbed };
}

export async function saveExpenseWithJournal(data) {
  // 1. Save expense — journal_posted starts false and is only flipped once
  // postExpenseJournal actually confirms the journal entry + lines exist.
  const { data: expRow, error } = await supabase.from('expenses')
    .insert({ ...data, vendor_id: data.vendor_id || null, journal_posted: false })
    .select().single();
  if (error) throw error;

  const result = await postExpenseJournal(expRow);
  return { id: expRow.id, ...result };
}

// Retroactively post a journal entry for an expense that was saved without
// one (missing Chart of Accounts entry at the time, historical data from
// before the JE-column-name fix, etc). Safe to call on any expense — pass
// only expenses that JournalHealthView has already confirmed have no
// matching journal_entries row, so this never double-posts.
export async function repostExpenseJournal(expRow) {
  const result = await postExpenseJournal(expRow);
  return { id: expRow.id, ...result };
}

// ── Bank Transaction → Journal Entry (Auto-post) ───────────────────────────────
//
// Bank transaction classification is centralized in src/lib/automation.js.
// This keeps import preview and actual journal posting on the exact same rules.

// Shared by saveBankTxnWithJournal (new import) and repostBankTxnJournal
// (retroactively posting an existing bank_transactions row). Never throws —
// returns skipped/skipReason so a batch import or re-post can carry on past
// one bad row instead of aborting or (worse) leaving journal_posted=true on
// a row that never actually got an entry.
async function postBankTxnJournal(txnRow, accounts, bizId, overrideMapping) {
  let mapping = overrideMapping;
  if (!mapping) mapping = classifyBankTransaction(txnRow, bizId);

  // Already in your books (a payment, expense or JV for the same money)? Link to it instead
  // of booking it a second time. See sql/migrations/006_bank_no_double.sql.
  const linked = await matchBankTxn(txnRow.id);
  if (linked) return { journalId: null, matched: true, matchedJournalId: linked.journal_id, matchedRef: linked.reference, matchedSource: linked.source, mapping, skipped: false };

  if (!bizId) {
    console.warn('JE skipped: no business_id resolvable for bank txn', txnRow);
    return { journalId: null, mapping, skipped: true, skipReason: 'no_business_id' };
  }
  const bizAccounts = accounts.filter(a => a.business_id === bizId);
  // The exact account first: "Drawings – Rushail" must not land in "Drawings" just because one
  // name contains the other. Loose matching is only a fallback for the auto-classifier's names.
  const findAcct = (name) => {
    const n = String(name || '').trim().toLowerCase();
    if (!n) return undefined;
    return bizAccounts.find(a => a.name.trim().toLowerCase() === n)
      || bizAccounts.find(a => a.name.toLowerCase().includes(n) || n.includes(a.name.toLowerCase()));
  };
  const debitAcct = findAcct(mapping.debitAcct);
  const creditAcct = findAcct(mapping.creditAcct);
  if (!debitAcct || !creditAcct) {
    console.warn('JE skipped: account not found', mapping, 'missing:', !debitAcct ? mapping.debitAcct : mapping.creditAcct);
    return { journalId: null, mapping, skipped: true, skipReason: 'account_not_found' };
  }

  const { data: jnl, error: jErr } = await supabase
    .from('journal_entries')
    .insert({
      business_id: bizId,
      entry_date: txnRow.txn_date || txnRow.date,
      reference: txnRow.reference || `BANK-${txnRow.id.slice(0, 8)}`,
      description: mapping.reason || txnRow.description || 'Bank transaction',
      narration: txnRow.description,
      source: 'bank_import',
      source_id: txnRow.id,
    })
    .select().single();
  if (jErr) return { journalId: null, mapping, skipped: true, skipReason: jErr.message };

  const { error: lErr } = await supabase.from('journal_lines').insert([
    { journal_id: jnl.id, account_id: debitAcct.id, type: 'debit', amount: txnRow.amount, narration: mapping.reason || txnRow.description },
    { journal_id: jnl.id, account_id: creditAcct.id, type: 'credit', amount: txnRow.amount, narration: mapping.reason || txnRow.description },
  ]);
  if (lErr) return { journalId: jnl.id, mapping, skipped: true, skipReason: lErr.message };

  // Only now, with the entry and both lines confirmed written, mark it posted.
  await supabase.from('bank_transactions').update({ journal_posted: true }).eq('id', txnRow.id);
  return { journalId: jnl.id, mapping, skipped: false };
}

// Main: save bank transaction + auto-generate journal entry
export async function saveBankTxnWithJournal(txnData, accounts, bizId) {
  // 1. Save bank transaction record — journal_posted starts false and is only
  // flipped once postBankTxnJournal confirms the journal entry + lines exist.
  const { data: txnRow, error: txnErr } = await supabase
    .from('bank_transactions')
    .insert({
      bank_account_id: txnData.bankAccountId,
      txn_date: txnData.date,
      description: txnData.description,
      reference: txnData.reference || '',
      type: txnData.type,
      amount: txnData.amount,
      reconciled: true,
      party_id: txnData.partyId || null,
      journal_posted: false,
    })
    .select().single();
  if (txnErr) throw txnErr;

  // 2. Determine debit/credit accounts — user-edited overrides take priority,
  // then rule engine, then fallback (no AI) — resolved inside postBankTxnJournal.
  let overrideMapping = null;
  if (txnData._overrideDebit && txnData._overrideCredit) {
    overrideMapping = { debitAcct: txnData._overrideDebit, creditAcct: txnData._overrideCredit, confidence: 'high', method: 'user' };
  }

  const result = await postBankTxnJournal(txnRow, accounts, bizId, overrideMapping);
  return { txnId: txnRow.id, ...result };
}

// Save a bank row "on hold": no journal entry, flagged pending_link so Journal Health leaves it alone
// until it is linked to an invoice / bill in Bank Receipts (the link creates the entry).
export async function saveBankTxnHeld(txnData) {
  const { data, error } = await supabase.from('bank_transactions').insert({
    bank_account_id: txnData.bankAccountId,
    txn_date: txnData.date,
    description: txnData.description,
    reference: txnData.reference || '',
    type: txnData.type,
    amount: txnData.amount,
    reconciled: true,
    party_id: null,
    journal_posted: false,
    pending_link: true,
  }).select().single();
  if (error) throw new Error(`${error.message} — run sql/migrations/003_bank_pending_link.sql in Supabase first.`);
  return { txnId: data.id };
}

// A statement row the importer recognised as already in your books: save it (so the bank
// statement is complete) and link it to your entry. If the database can't confirm the match,
// it stays on hold for linking — it is never booked a second time.
export async function saveBankTxnInBooks(txnData) {
  const held = await saveBankTxnHeld(txnData);
  const linked = await matchBankTxn(held.txnId);
  if (linked) await supabase.from('bank_transactions').update({ pending_link: false }).eq('id', held.txnId);
  return { txnId: held.txnId, matched: !!linked, matchedRef: linked?.reference || null, journalId: null };
}

// Import a parsed statement as held rows (no journal entries). Duplicates must be filtered by the caller.
export async function saveBankTxnsHeldBulk(rows, bankAccountId) {
  if (!rows.length) return 0;
  const payload = rows.map(t => ({
    bank_account_id: bankAccountId, txn_date: t.date, description: t.description, reference: t.reference || '',
    type: t.type, amount: t.amount, reconciled: true, party_id: null, journal_posted: false, pending_link: true,
  }));
  let n = 0;
  for (let i = 0; i < payload.length; i += 200) {
    const { data, error } = await supabase.from('bank_transactions').insert(payload.slice(i, i + 200)).select('id');
    if (error) throw new Error(`${error.message}${n ? ` (${n} rows were saved before this)` : ''} — make sure sql/migrations/003_bank_pending_link.sql has been run.`);
    n += data.length;
  }
  return n;
}

// Name / categorise bank rows. Rows given the same name are shown as one group in Bank -> Grouped.
// patch = { name?, category? }
export async function setBankTxnGroup(ids, patch) {
  if (!ids.length) return;
  const upd = {};
  if ('name' in patch) upd.group_name = (patch.name || '').trim() || null;
  if ('category' in patch) upd.group_category = patch.category || null;
  const { error } = await supabase.from('bank_transactions').update(upd).in('id', ids);
  if (error) throw new Error(`${error.message} — run sql/migrations/004_bank_group_name.sql in Supabase first.`);
}

// Post a held row to the books against two accounts you pick (rent, salary, loan, charges…).
export async function postHeldBankTxn(txn, debitAcct, creditAcct, accounts, bizId) {
  const res = await postBankTxnJournal(txn, accounts, bizId, { debitAcct, creditAcct, confidence: 'high', method: 'user' });
  if (!res.skipped) await supabase.from('bank_transactions').update({ pending_link: false }).eq('id', txn.id);
  return res;
}

// Split one bank row across several accounts (e.g. ₹10,000 out = ₹6,000 Rent + ₹4,000 Staff Salary).
// One journal entry: the bank account on one side, your parts on the other. The parts must add up to
// the bank amount exactly. parts = [{ account: '<account name>', amount, note? }]
export async function postSplitBankTxn(txn, bankAcctName, parts, accounts, bizId) {
  const amount = Number(txn.amount);
  const clean = (parts || []).filter(p => p.account && Number(p.amount) > 0).map(p => ({ ...p, amount: Math.round(Number(p.amount) * 100) / 100 }));
  if (clean.length < 1) throw new Error('Add at least one account with an amount.');
  const total = clean.reduce((s, p) => s + p.amount, 0);
  if (Math.abs(total - amount) > 0.005) throw new Error(`The parts add up to ${total.toFixed(2)}, but the bank row is ${amount.toFixed(2)}.`);
  if (!bizId) throw new Error('Could not tell which business this bank row belongs to.');
  const linked = await matchBankTxn(txn.id);
  if (linked) {
    await supabase.from('bank_transactions').update({ pending_link: false }).eq('id', txn.id);
    return { matched: true, matchedRef: linked.reference };
  }
  const biz = accounts.filter(a => a.business_id === bizId);
  const byName = n => biz.find(a => a.name === n);
  const bank = byName(bankAcctName);
  if (!bank) throw new Error(`Account "${bankAcctName}" not found.`);
  const lineAccts = clean.map(p => { const a = byName(p.account); if (!a) throw new Error(`Account "${p.account}" not found.`); return a; });
  const out = txn.type === 'debit';        // money out: Dr parts / Cr bank. Money in: Dr bank / Cr parts.
  const what = clean.map(p => p.account).join(' + ');
  const { data: jnl, error: jErr } = await supabase.from('journal_entries').insert({
    business_id: bizId,
    entry_date: txn.txn_date || txn.date,
    reference: txn.reference || `BANK-${txn.id.slice(0, 8)}`,
    description: `Split: ${what}`,
    narration: txn.description,
    source: 'bank_import',
    source_id: txn.id,
  }).select().single();
  if (jErr) throw jErr;
  const lines = [
    ...clean.map((p, i) => ({ journal_id: jnl.id, account_id: lineAccts[i].id, type: out ? 'debit' : 'credit', amount: p.amount, narration: p.note || txn.description })),
    { journal_id: jnl.id, account_id: bank.id, type: out ? 'credit' : 'debit', amount, narration: txn.description },
  ];
  const { error: lErr } = await supabase.from('journal_lines').insert(lines);
  if (lErr) { await supabase.from('journal_entries').delete().eq('id', jnl.id); throw lErr; }
  await supabase.from('bank_transactions').update({ journal_posted: true, pending_link: false }).eq('id', txn.id);
  return { journalId: jnl.id };
}

// Self-contained loader for the "Link bank payment" button on the Invoices page, so Invoices itself
// doesn't have to load every bank row up front. Returns bank rows of one direction for the given
// business, their links, and the ids of bank rows that already have their own journal entry.
export async function loadLinkableBankData(businessId, type) {
  const { data: accts, error: aErr } = await supabase.from('bank_accounts').select('id').eq('business_id', businessId);
  if (aErr) throw aErr;
  const ids = (accts || []).map(a => a.id);
  if (!ids.length) return { txns: [], links: [], journalIds: new Set() };
  const pageAll = async (build) => {
    let all = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await build().order('id').range(from, from + 999);
      if (error) throw error;
      all = all.concat(data || []);
      if (!data || data.length < 1000) break;
    }
    return all;
  };
  const txns = await pageAll(() => supabase.from('bank_transactions').select('*').in('bank_account_id', ids).eq('type', type));
  const links = await pageAll(() => supabase.from('bank_txn_links').select('*'));
  const je = await pageAll(() => supabase.from('journal_entries').select('id,source_id').eq('source', 'bank_import'));
  return { txns, links, journalIds: new Set(je.map(j => j.source_id)) };
}

// Manual cash deposit into / withdrawal from the bank. Reuses the normal bank
// transaction path (so it appears on the bank ledger, reconciliation and
// duplicate detection) but forces the journal to a Bank <-> Cash in Hand
// transfer instead of letting the rule engine guess revenue/expense.
//   deposit    : bank credit,  Dr Bank Account / Cr Cash in Hand
//   withdrawal : bank debit,   Dr Cash in Hand / Cr Bank Account
export async function saveCashTransfer({ direction, bankAccountId, date, amount, reference, description }, accounts, bizId) {
  const bizAccounts = (accounts || []).filter(a => a.business_id === bizId);
  const hasCash = bizAccounts.some(a => a.name.toLowerCase().includes('cash in hand'));
  const hasBank = bizAccounts.some(a => a.name.toLowerCase().includes('bank account'));
  if (!hasCash) throw new Error('No "Cash in Hand" account found in Chart of Accounts for this business — add it first.');
  if (!hasBank) throw new Error('No "Bank Account" ledger found in Chart of Accounts for this business.');
  const isDeposit = direction === 'deposit';
  return saveBankTxnWithJournal({
    bankAccountId,
    date,
    description: description || (isDeposit ? 'Cash deposit' : 'Cash withdrawal'),
    reference: reference || '',
    type: isDeposit ? 'credit' : 'debit',
    amount: Number(amount),
    _overrideDebit: isDeposit ? 'Bank Account' : 'Cash in Hand',
    _overrideCredit: isDeposit ? 'Cash in Hand' : 'Bank Account',
  }, accounts, bizId);
}

// Retroactively post a journal entry for a bank transaction that was saved
// without one. `bankAccounts` is the loaded bank_accounts list, used to
// resolve the transaction's business_id (bank_transactions doesn't store it
// directly — it's inherited from the bank account it belongs to).
export async function repostBankTxnJournal(txnRow, accounts, bankAccounts) {
  const acct = (bankAccounts || []).find(b => b.id === txnRow.bank_account_id);
  const bizId = acct?.business_id || null;
  const result = await postBankTxnJournal(txnRow, accounts, bizId, null);
  return { txnId: txnRow.id, ...result };
}

// ── Bank Accounts ──────────────────────────────────────────────────────────────
export async function saveBankAccount(data, id) {
  if (id) {
    const { error } = await supabase.from('bank_accounts').update(data).eq('id', id);
    if (error) throw error;
  } else {
    const { error } = await supabase.from('bank_accounts').insert(data);
    if (error) throw error;
  }
}
export async function saveBankTxn(data) {
  const { error } = await supabase.from('bank_transactions').insert(data);
  if (error) throw error;
}
// Fix a bank row you added or imported wrongly. Amount / date / direction can only change while the row
// isn't in the books yet (the caller checks); name and narration can always change.
export async function updateBankTxn(id, patch) {
  const upd = {};
  for (const k of ['txn_date', 'description', 'reference', 'type', 'amount', 'group_name']) if (k in patch) upd[k] = patch[k];
  if ('amount' in upd) { upd.amount = Number(upd.amount); if (!(upd.amount > 0)) throw new Error('Amount must be more than zero.'); }
  if ('group_name' in upd) upd.group_name = (upd.group_name || '').trim() || null;
  must(await supabase.from('bank_transactions').update(upd).eq('id', id), 'Bank transaction update');
}
export async function deleteBankTxn(id) {
  await deleteJournalsFor('bank_import', id);
  must(await supabase.from('bank_transactions').delete().eq('id', id), 'Bank transaction delete');
}

// ── Delivery Challans ──────────────────────────────────────────────────────────
export async function saveChallan(challan, items, id) {
  const challanData = {
    business_id: challan.business_id,
    party_id: challan.party_id,
    challan_number: challan.challan_number,
    challan_date: challan.challan_date,
    purpose: challan.purpose,
    vehicle_number: challan.vehicle_number || null,
    transport_mode: challan.transport_mode || null,
    lr_number: challan.lr_number || null,
    driver_name: challan.driver_name || null,
    dispatch_from: challan.dispatch_from || null,
    dispatch_to: challan.dispatch_to || null,
    linked_invoice_id: challan.linked_invoice_id || null,
    eway_bill_number: challan.eway_bill_number || null,
    notes: challan.notes || null,
    status: challan.status || 'draft',
    subtotal: challan.subtotal,
    cgst_amount: challan.cgst_amount,
    sgst_amount: challan.sgst_amount,
    igst_amount: challan.igst_amount,
    tax_amount: challan.tax_amount,
    total: challan.total,
    is_interstate: challan.is_interstate,
    ...(challan.ops_order_key ? { ops_order_key: challan.ops_order_key, po_number: challan.po_number || null } : {}),
  };

  let cid = id;
  if (id) {
    const { error } = await supabase.from('delivery_challans').update(challanData).eq('id', id);
    if (error) throw new Error(`Challan save failed: ${error.message}`);
    must(await supabase.from('delivery_challan_items').delete().eq('challan_id', id), 'Replacing challan lines');
  } else {
    const { data, error } = await supabase.from('delivery_challans').insert(challanData).select().single();
    if (error) throw new Error(`Challan save failed: ${error.message}`);
    cid = data.id;
  }

  if (items?.length) {
    const rows = items.map(it => ({
      challan_id: cid,
      description: it.description,
      hsn_code: it.hsn_code || null,
      unit: it.unit || 'Nos',
      quantity: Number(it.quantity),
      unit_price: Number(it.unit_price),
      discount_percent: Number(it.discount_percent || 0),
      tax_percent: Number(it.tax_percent || 0),
      taxable_amount: Number(it.taxable || 0),
      cgst_amount: Number(it.cgst || 0),
      sgst_amount: Number(it.sgst || 0),
      igst_amount: Number(it.igst || 0),
      amount: Number(it.lineTotal || 0),
    }));
    const { error } = await supabase.from('delivery_challan_items').insert(rows);
    if (error) throw new Error(`Challan items save failed: ${error.message}`);
  }
  return cid;
}

export async function getChallanItems(challanId) {
  const { data } = await supabase.from('delivery_challan_items').select('*').eq('challan_id', challanId);
  return data || [];
}

export async function deleteChallan(id) {
  must(await supabase.from('delivery_challan_items').delete().eq('challan_id', id), 'Challan lines delete');
  must(await supabase.from('delivery_challans').delete().eq('id', id), 'Challan delete');
}

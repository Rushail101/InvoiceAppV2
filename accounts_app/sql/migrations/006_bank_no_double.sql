-- ═══════════════════════════════════════════════════════════════════════════
-- Stop bank imports from booking money twice
--
-- A bank statement row that is the same money as a payment / expense / manual JV you
-- already entered (same business, same direction through the bank ledger, same amount,
-- within 3 days) is LINKED to that entry instead of getting a second journal entry.
--
-- Safe to run more than once. It adds one column and some functions. It does not
-- change or delete anything when you run it; duplicates are only fixed when you press
-- "Fix" in Journal Health (or automatically for NEW imports and NEW entries).
-- ═══════════════════════════════════════════════════════════════════════════

-- 1. Which of your own entries books this bank row (null = it has its own bank-import entry)
ALTER TABLE accounts_erp.bank_transactions ADD COLUMN IF NOT EXISTS matched_journal_id uuid
  REFERENCES accounts_erp.journal_entries(id) ON DELETE SET NULL;
ALTER TABLE accounts_erp.bank_transactions ADD COLUMN IF NOT EXISTS journal_posted boolean DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_bank_txn_matched_je ON accounts_erp.bank_transactions(matched_journal_id);

-- 2. The business's bank ledgers ("Bank Account", "ICICI Bank"…, never "Bank Charges")
CREATE OR REPLACE FUNCTION accounts_erp.bank_ledger_ids(p_biz uuid)
RETURNS SETOF uuid LANGUAGE sql STABLE SET search_path = accounts_erp, public AS $$
  SELECT a.id FROM accounts_erp.accounts a
  WHERE a.business_id = p_biz AND a.name ~* 'bank'
    AND a.name !~* 'charge|fee|interest|loan|overdraft|\mod\M|commission|suspense|clearing'
    AND (a."group" = 'asset' OR a.name ~* 'bank account');
$$;

-- 3. How much one entry moves the bank: + money in (Dr Bank), − money out (Cr Bank)
CREATE OR REPLACE FUNCTION accounts_erp.bank_move(p_journal uuid, p_biz uuid)
RETURNS numeric LANGUAGE sql STABLE SET search_path = accounts_erp, public AS $$
  SELECT round(coalesce(sum(CASE WHEN l.type = 'debit' THEN l.amount ELSE -l.amount END), 0), 2)
  FROM accounts_erp.journal_lines l
  WHERE l.journal_id = p_journal AND l.account_id IN (SELECT accounts_erp.bank_ledger_ids(p_biz));
$$;

-- 4. Link a bank row to an entry that already books it, and remove the row's own
--    bank-import entry if it has one. The money stays booked exactly once.
CREATE OR REPLACE FUNCTION accounts_erp.link_bank_txn(p_txn_id uuid, p_journal_id uuid)
RETURNS json LANGUAGE plpgsql SECURITY DEFINER SET search_path = accounts_erp, public AS $$
DECLARE je accounts_erp.journal_entries; removed int;
BEGIN
  SELECT * INTO je FROM accounts_erp.journal_entries WHERE id = p_journal_id;
  IF je.id IS NULL THEN RAISE EXCEPTION 'That journal entry no longer exists'; END IF;
  IF je.source = 'bank_import' THEN RAISE EXCEPTION 'Pick your own entry, not another bank import'; END IF;
  IF NOT EXISTS (SELECT 1 FROM accounts_erp.bank_transactions WHERE id = p_txn_id) THEN
    -- the bank row is gone; only its leftover bank-import entry needs removing
    DELETE FROM accounts_erp.journal_entries WHERE source = 'bank_import' AND source_id = p_txn_id;
    RETURN json_build_object('journal_id', je.id, 'reference', je.reference, 'removed', true);
  END IF;
  DELETE FROM accounts_erp.journal_entries WHERE source = 'bank_import' AND source_id = p_txn_id;
  GET DIAGNOSTICS removed = ROW_COUNT;
  UPDATE accounts_erp.bank_transactions SET matched_journal_id = je.id, journal_posted = true WHERE id = p_txn_id;
  RETURN json_build_object('journal_id', je.id, 'reference', je.reference, 'description', je.description, 'source', je.source, 'removed', removed > 0);
END $$;

-- Entries that were reversed (or are reversals) never take part in matching
CREATE OR REPLACE FUNCTION accounts_erp.is_reversed(p_journal uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = accounts_erp, public AS $$
  SELECT EXISTS (SELECT 1 FROM accounts_erp.journal_entries r WHERE r.source = 'reversal' AND r.source_id = p_journal)
      OR EXISTS (SELECT 1 FROM accounts_erp.journal_entries r WHERE r.id = p_journal AND r.source = 'reversal');
$$;

-- An entry already tied to a bank row: linked to one, or a payment linked through Bank Receipts
CREATE OR REPLACE FUNCTION accounts_erp.entry_has_bank_row(p_journal uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path = accounts_erp, public AS $$
DECLARE src text; sid uuid; hit boolean;
BEGIN
  IF EXISTS (SELECT 1 FROM accounts_erp.bank_transactions WHERE matched_journal_id = p_journal) THEN RETURN true; END IF;
  SELECT source, source_id INTO src, sid FROM accounts_erp.journal_entries WHERE id = p_journal;
  IF src = 'payment' AND sid IS NOT NULL AND to_regclass('accounts_erp.bank_txn_links') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM accounts_erp.bank_txn_links WHERE payment_id = $1)' INTO hit USING sid;
    RETURN coalesce(hit, false);
  END IF;
  RETURN false;
END $$;

-- 5. IMPORT: before a bank row gets its own entry, look for one you already made.
--    Returns the linked entry, or null if there is none (then the app books it as before).
CREATE OR REPLACE FUNCTION accounts_erp.match_bank_txn(p_txn_id uuid)
RETURNS json LANGUAGE plpgsql SECURITY DEFINER SET search_path = accounts_erp, public AS $$
DECLARE t record; biz uuid; want numeric; best uuid;
BEGIN
  SELECT bt.*, ba.business_id AS biz INTO t
  FROM accounts_erp.bank_transactions bt JOIN accounts_erp.bank_accounts ba ON ba.id = bt.bank_account_id
  WHERE bt.id = p_txn_id;
  IF t.id IS NULL OR t.matched_journal_id IS NOT NULL THEN RETURN NULL; END IF;
  biz := t.biz;
  want := CASE WHEN t.type = 'credit' THEN 1 ELSE -1 END * round(t.amount, 2);
  SELECT e.id INTO best
  FROM accounts_erp.journal_entries e
  WHERE e.business_id = biz
    AND coalesce(e.source, '') <> 'bank_import'
    AND e.entry_date BETWEEN t.txn_date - 3 AND t.txn_date + 3
    AND NOT accounts_erp.is_reversed(e.id)
    AND NOT accounts_erp.entry_has_bank_row(e.id)
    AND abs(accounts_erp.bank_move(e.id, biz) - want) < 0.01
  ORDER BY abs(e.entry_date - t.txn_date), e.created_at
  LIMIT 1;
  IF best IS NULL THEN RETURN NULL; END IF;
  RETURN accounts_erp.link_bank_txn(p_txn_id, best);
END $$;

-- 6. NEW ENTRY: you typed a JV / expense / payment for money the bank import already booked.
--    The bank row is re-pointed at your entry and its bank-import entry removed.
CREATE OR REPLACE FUNCTION accounts_erp.absorb_bank_import(p_journal_id uuid)
RETURNS json LANGUAGE plpgsql SECURITY DEFINER SET search_path = accounts_erp, public AS $$
DECLARE je accounts_erp.journal_entries; mv numeric; txn uuid; other_names text[];
BEGIN
  SELECT * INTO je FROM accounts_erp.journal_entries WHERE id = p_journal_id;
  IF je.id IS NULL OR coalesce(je.source, '') IN ('bank_import', 'reversal') THEN RETURN NULL; END IF;
  IF accounts_erp.entry_has_bank_row(je.id) THEN RETURN NULL; END IF;
  mv := accounts_erp.bank_move(je.id, je.business_id);
  IF mv = 0 THEN RETURN NULL; END IF;
  SELECT array_agg(a.name) INTO other_names FROM accounts_erp.journal_lines l JOIN accounts_erp.accounts a ON a.id = l.account_id
  WHERE l.journal_id = je.id AND l.account_id NOT IN (SELECT accounts_erp.bank_ledger_ids(je.business_id));
  SELECT b.source_id INTO txn
  FROM accounts_erp.journal_entries b
  JOIN accounts_erp.bank_transactions bt ON bt.id = b.source_id AND bt.matched_journal_id IS NULL
  WHERE b.business_id = je.business_id AND b.source = 'bank_import'
    AND b.entry_date BETWEEN je.entry_date - 3 AND je.entry_date + 3
    AND NOT accounts_erp.is_reversed(b.id)
    AND abs(accounts_erp.bank_move(b.id, je.business_id) - mv) < 0.01
  ORDER BY abs(b.entry_date - je.entry_date),
           (SELECT count(*) FROM accounts_erp.journal_lines l JOIN accounts_erp.accounts a ON a.id = l.account_id
             WHERE l.journal_id = b.id AND a.name = ANY(coalesce(other_names, '{}'))) DESC,
           b.created_at
  LIMIT 1;
  IF txn IS NULL THEN RETURN NULL; END IF;
  RETURN accounts_erp.link_bank_txn(txn, je.id);
END $$;

GRANT EXECUTE ON FUNCTION accounts_erp.bank_ledger_ids(uuid), accounts_erp.bank_move(uuid, uuid), accounts_erp.is_reversed(uuid), accounts_erp.entry_has_bank_row(uuid),
  accounts_erp.link_bank_txn(uuid, uuid), accounts_erp.match_bank_txn(uuid), accounts_erp.absorb_bank_import(uuid)
  TO anon, authenticated, service_role;

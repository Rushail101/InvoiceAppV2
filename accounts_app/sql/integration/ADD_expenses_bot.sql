-- ═══════════════════════════════════════════════════════════════════════════
-- Needle Point — expenses from Telegram
-- Safe to run more than once. Adds columns and functions only; it does not
-- change or delete any existing expense, journal entry or file.
-- ═══════════════════════════════════════════════════════════════════════════

-- 1. Extra details on each expense (all optional)
ALTER TABLE accounts_erp.expenses ADD COLUMN IF NOT EXISTS attachment_path text;   -- payment screenshot / receipt
ALTER TABLE accounts_erp.expenses ADD COLUMN IF NOT EXISTS attachment_name text;
ALTER TABLE accounts_erp.expenses ADD COLUMN IF NOT EXISTS bill_path       text;   -- supplier's bill / invoice
ALTER TABLE accounts_erp.expenses ADD COLUMN IF NOT EXISTS bill_name       text;
ALTER TABLE accounts_erp.expenses ADD COLUMN IF NOT EXISTS payee           text;   -- name as shown on the screenshot
ALTER TABLE accounts_erp.expenses ADD COLUMN IF NOT EXISTS logged_by       text;   -- who sent it on Telegram
ALTER TABLE accounts_erp.expenses ADD COLUMN IF NOT EXISTS source          text;   -- 'telegram' or null (typed in the app)
ALTER TABLE accounts_erp.expenses ADD COLUMN IF NOT EXISTS tg_file_uid     text;   -- same screenshot forwarded twice = same id
CREATE INDEX IF NOT EXISTS idx_expenses_reference ON accounts_erp.expenses(reference);
CREATE INDEX IF NOT EXISTS idx_expenses_tg_file   ON accounts_erp.expenses(tg_file_uid);

-- 2. Private bucket for screenshots and bills (the app already uses this name)
INSERT INTO storage.buckets (id, name, public)
VALUES ('expense-attachments', 'expense-attachments', false)
ON CONFLICT (id) DO NOTHING;

-- 3. Has this payment been logged already? (same screenshot, or same UTR)
CREATE OR REPLACE FUNCTION accounts_erp.bot_find_expense_dup(p_file_uid text, p_reference text)
RETURNS json LANGUAGE sql STABLE SECURITY DEFINER SET search_path = accounts_erp, public AS $$
  SELECT row_to_json(x) FROM (
    SELECT e.id, e.amount, e.expense_date, e.category, e.description, e.logged_by, e.payee
    FROM accounts_erp.expenses e
    WHERE (p_file_uid IS NOT NULL AND p_file_uid <> '' AND e.tg_file_uid = p_file_uid)
       OR (p_reference IS NOT NULL AND length(p_reference) >= 6 AND e.reference = p_reference)
    ORDER BY e.created_at DESC LIMIT 1
  ) x;
$$;

-- 4. Category the same payee was given last time (so it learns)
CREATE OR REPLACE FUNCTION accounts_erp.bot_last_category(p_payee text)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = accounts_erp, public AS $$
  SELECT e.category FROM accounts_erp.expenses e
  WHERE p_payee IS NOT NULL AND length(p_payee) >= 3 AND lower(e.payee) = lower(p_payee)
  ORDER BY e.created_at DESC LIMIT 1;
$$;

-- 5. Save one expense and post its journal entry, the same way the app does:
--    Dr <expense account for the category>, Cr Bank Account (or Cash in Hand for cash).
--    If an account is missing, the expense is still saved with journal_posted = false
--    and shows up in Journal Health to post later, exactly like the app.
CREATE OR REPLACE FUNCTION accounts_erp.bot_save_expense(p jsonb)
RETURNS json LANGUAGE plpgsql SECURITY DEFINER SET search_path = accounts_erp, public AS $$
DECLARE
  biz uuid; e accounts_erp.expenses; acct_name text; exp_acct uuid; pay_acct uuid; jid uuid; vend uuid;
BEGIN
  SELECT ops_business_id INTO biz FROM accounts_erp.integration_settings WHERE id = 1;
  IF biz IS NULL THEN SELECT id INTO biz FROM accounts_erp.businesses ORDER BY created_at LIMIT 1; END IF;
  IF biz IS NULL THEN RAISE EXCEPTION 'No business set up in the invoice ERP yet'; END IF;
  IF coalesce((p->>'amount')::numeric, 0) <= 0 THEN RAISE EXCEPTION 'Amount must be more than 0'; END IF;

  -- payee matches a vendor/employee party? link it
  IF coalesce(p->>'payee', '') <> '' THEN
    SELECT id INTO vend FROM accounts_erp.parties
    WHERE business_id = biz AND type IN ('vendor', 'employee') AND lower(name) = lower(p->>'payee') LIMIT 1;
  END IF;

  INSERT INTO accounts_erp.expenses (business_id, vendor_id, category, description, amount, expense_date, method, reference,
                                     attachment_path, attachment_name, payee, logged_by, source, tg_file_uid, journal_posted)
  VALUES (biz, vend, coalesce(nullif(p->>'category', ''), 'Miscellaneous'), nullif(p->>'description', ''),
          round((p->>'amount')::numeric, 2), coalesce((p->>'expense_date')::date, current_date),
          coalesce(nullif(p->>'method', ''), 'UPI'), nullif(p->>'reference', ''),
          nullif(p->>'attachment_path', ''), nullif(p->>'attachment_name', ''), nullif(p->>'payee', ''),
          nullif(p->>'logged_by', ''), 'telegram', nullif(p->>'tg_file_uid', ''), false)
  RETURNING * INTO e;

  acct_name := CASE e.category
    WHEN 'Raw Materials' THEN 'Raw Materials' WHEN 'Job work' THEN 'Job Work' WHEN 'Wages & Salaries' THEN 'Wages'
    WHEN 'Rent' THEN 'Rent' WHEN 'Utilities' THEN 'Utilities' WHEN 'Shipping & Freight' THEN 'Shipping'
    WHEN 'Marketing' THEN 'Marketing' WHEN 'Software' THEN 'Software' WHEN 'Travel' THEN 'Travel'
    WHEN 'Equipment' THEN 'Fixed Assets' ELSE 'Miscellaneous' END;
  SELECT id INTO exp_acct FROM accounts_erp.accounts WHERE business_id = biz AND name ILIKE '%' || acct_name || '%' ORDER BY code LIMIT 1;
  IF e.method = 'Cash' THEN
    SELECT id INTO pay_acct FROM accounts_erp.accounts WHERE business_id = biz AND name ILIKE '%Cash in Hand%' ORDER BY code LIMIT 1;
  ELSE
    SELECT id INTO pay_acct FROM accounts_erp.accounts WHERE business_id = biz AND name ILIKE '%Bank Account%' ORDER BY code LIMIT 1;
    IF pay_acct IS NULL THEN
      SELECT id INTO pay_acct FROM accounts_erp.accounts WHERE business_id = biz AND name ILIKE '%Cash in Hand%' ORDER BY code LIMIT 1;
    END IF;
  END IF;

  IF exp_acct IS NOT NULL AND pay_acct IS NOT NULL THEN
    INSERT INTO accounts_erp.journal_entries (business_id, entry_date, reference, description, narration, source, source_id)
    VALUES (biz, e.expense_date, coalesce(e.reference, 'EXP-' || left(e.id::text, 8)),
            e.category || coalesce(' — ' || e.description, ''), coalesce(e.description, ''), 'expense', e.id)
    RETURNING id INTO jid;
    INSERT INTO accounts_erp.journal_lines (journal_id, account_id, type, amount, narration) VALUES
      (jid, exp_acct, 'debit',  e.amount, e.category),
      (jid, pay_acct, 'credit', e.amount, coalesce(e.method, 'Payment'));
    UPDATE accounts_erp.expenses SET journal_posted = true WHERE id = e.id;
  END IF;

  RETURN json_build_object('id', e.id, 'business_id', biz, 'journal_posted', jid IS NOT NULL);
END $$;

-- 6. Undo right after saving (removes the expense and its journal entry)
CREATE OR REPLACE FUNCTION accounts_erp.bot_delete_expense(p_id uuid)
RETURNS json LANGUAGE plpgsql SECURITY DEFINER SET search_path = accounts_erp, public AS $$
DECLARE e accounts_erp.expenses;
BEGIN
  SELECT * INTO e FROM accounts_erp.expenses WHERE id = p_id AND source = 'telegram';
  IF e.id IS NULL THEN RAISE EXCEPTION 'That expense is already gone'; END IF;
  DELETE FROM accounts_erp.journal_entries WHERE source = 'expense' AND source_id = e.id;
  DELETE FROM accounts_erp.expenses WHERE id = e.id;
  RETURN json_build_object('attachment_path', e.attachment_path, 'bill_path', e.bill_path);
END $$;

-- 7. Totals for /spent
CREATE OR REPLACE FUNCTION accounts_erp.bot_expense_summary(p_today date)
RETURNS json LANGUAGE sql STABLE SECURITY DEFINER SET search_path = accounts_erp, public AS $$
  WITH biz AS (SELECT coalesce((SELECT ops_business_id FROM accounts_erp.integration_settings WHERE id = 1),
                               (SELECT id FROM accounts_erp.businesses ORDER BY created_at LIMIT 1)) AS id),
  m AS (SELECT e.* FROM accounts_erp.expenses e, biz
        WHERE e.business_id = biz.id AND e.expense_date >= date_trunc('month', p_today)::date AND e.expense_date <= p_today)
  SELECT json_build_object(
    'today',       (SELECT coalesce(sum(amount), 0) FROM m WHERE expense_date = p_today),
    'today_count', (SELECT count(*) FROM m WHERE expense_date = p_today),
    'month',       (SELECT coalesce(sum(amount), 0) FROM m),
    'by_category', (SELECT coalesce(json_agg(c ORDER BY c.total DESC), '[]') FROM
                     (SELECT category, sum(amount) AS total FROM m GROUP BY category) c),
    'by_person',   (SELECT coalesce(json_agg(c ORDER BY c.total DESC), '[]') FROM
                     (SELECT coalesce(logged_by, 'Typed in app') AS name, sum(amount) AS total FROM m GROUP BY 1) c),
    'last',        (SELECT coalesce(json_agg(c), '[]') FROM
                     (SELECT amount, category, description, payee, logged_by, expense_date FROM m ORDER BY created_at DESC LIMIT 5) c));
$$;

-- Only the bot (service role) calls these
REVOKE ALL ON FUNCTION accounts_erp.bot_find_expense_dup(text, text), accounts_erp.bot_last_category(text),
  accounts_erp.bot_save_expense(jsonb), accounts_erp.bot_delete_expense(uuid), accounts_erp.bot_expense_summary(date)
  FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION accounts_erp.bot_find_expense_dup(text, text), accounts_erp.bot_last_category(text),
  accounts_erp.bot_save_expense(jsonb), accounts_erp.bot_delete_expense(uuid), accounts_erp.bot_expense_summary(date)
  TO service_role;

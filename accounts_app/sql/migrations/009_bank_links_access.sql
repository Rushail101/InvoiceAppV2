-- Fix: "new row violates row-level security policy for table bank_txn_links" when linking a
-- bank payment. Supabase switched on row-level security for some newer tables with no rule
-- that lets the app read or write them (same problem "Not a double" had).
-- This adds the app's usual open rule ONLY to accounts_erp tables that have security on but
-- no rule at all; tables that already have rules are left exactly as they are.
-- Safe to run more than once.
DO $$
DECLARE t record;
BEGIN
  FOR t IN
    SELECT c.relname
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'accounts_erp' AND c.relkind = 'r' AND c.relrowsecurity
      AND NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'accounts_erp' AND p.tablename = c.relname)
  LOOP
    EXECUTE format('CREATE POLICY %I ON accounts_erp.%I FOR ALL USING (true) WITH CHECK (true)', t.relname || '_all', t.relname);
    EXECUTE format('GRANT ALL ON accounts_erp.%I TO anon, authenticated, service_role', t.relname);
    RAISE NOTICE 'Opened for the app: accounts_erp.%', t.relname;
  END LOOP;
END $$;

-- Make sure bank_txn_links is covered even if it had a rule that blocks writes.
ALTER TABLE accounts_erp.bank_txn_links ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "bank_txn_links_all" ON accounts_erp.bank_txn_links;
CREATE POLICY "bank_txn_links_all" ON accounts_erp.bank_txn_links FOR ALL USING (true) WITH CHECK (true);
GRANT ALL ON accounts_erp.bank_txn_links TO anon, authenticated, service_role;

-- Which tables are now open to the app (for your reference):
SELECT tablename, policyname FROM pg_policies WHERE schemaname = 'accounts_erp' ORDER BY tablename;

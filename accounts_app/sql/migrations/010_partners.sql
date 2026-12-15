-- 010 · Partners: salary (remuneration), interest, TDS, drawings and loans per partner.
-- Used by the Partners page in the finance ERP. Safe to run more than once.

CREATE TABLE IF NOT EXISTS accounts_erp.partners (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id         uuid REFERENCES accounts_erp.businesses(id) ON DELETE CASCADE,
  name                text NOT NULL,
  pan                 text,
  share_pct           numeric(6,2) DEFAULT 0,          -- profit-sharing ratio, as in the deed
  monthly_salary      numeric(12,2) DEFAULT 0,         -- remuneration per month, as in the deed
  working             boolean DEFAULT true,            -- only working partners' salary is deductible
  capital_interest_pct numeric(5,2) DEFAULT 0,         -- interest on capital, % a year (deed; max 12)
  loan_interest_pct   numeric(5,2) DEFAULT 0,          -- interest on the partner's loan, % a year
  bank_names          text,                            -- names this partner shows up as in bank narrations
  capital_account_id  uuid REFERENCES accounts_erp.accounts(id) ON DELETE SET NULL,
  drawings_account_id uuid REFERENCES accounts_erp.accounts(id) ON DELETE SET NULL,
  loan_account_id     uuid REFERENCES accounts_erp.accounts(id) ON DELETE SET NULL,
  active              boolean DEFAULT true,
  notes               text,
  created_at          timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_partners_business ON accounts_erp.partners(business_id);

-- Supabase switches row-level security on for new tables; let the app use this one
-- (same open rule as the app's other tables).
ALTER TABLE accounts_erp.partners ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "partners_all" ON accounts_erp.partners;
CREATE POLICY "partners_all" ON accounts_erp.partners FOR ALL USING (true) WITH CHECK (true);
GRANT ALL ON accounts_erp.partners TO anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';

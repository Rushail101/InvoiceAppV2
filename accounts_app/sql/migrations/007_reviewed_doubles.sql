-- ═══════════════════════════════════════════════════════════════════════════
-- Journal Health: remember pairs you checked and marked "Not a double"
-- Safe to run more than once. Adds one table only.
-- ═══════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS accounts_erp.reviewed_doubles (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  journal_a  uuid NOT NULL REFERENCES accounts_erp.journal_entries(id) ON DELETE CASCADE,
  journal_b  uuid NOT NULL REFERENCES accounts_erp.journal_entries(id) ON DELETE CASCADE,
  note       text,
  created_at timestamptz DEFAULT now(),
  UNIQUE (journal_a, journal_b)
);
GRANT ALL ON accounts_erp.reviewed_doubles TO anon, authenticated, service_role;

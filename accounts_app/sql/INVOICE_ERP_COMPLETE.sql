-- ═══════════════════════════════════════════════════════════════════════════
-- Invoice ERP (accounts_erp) — everything this app needs to work with the
-- operations app, in one file.
--
-- Run in the SQL editor AFTER the operations app's supabase/ops_install.sql.
-- Safe to run again; touches only the accounts_erp and ops schemas. Contains:
--   Part A  accounts updates 001–005 (already-applied parts are skipped)
--   Part B  the link with the operations app (brands ⇄ parties, orders, payroll)
-- ═══════════════════════════════════════════════════════════════════════════
do $$ begin
  if not exists (select 1 from information_schema.schemata where schema_name = 'ops') then
    raise exception 'Run the operations app''s supabase/ops_install.sql first, then this file.';
  end if;
  if not exists (select 1 from information_schema.schemata where schema_name = 'accounts_erp') then
    raise exception 'No accounts_erp schema in this project: run accounts_app/sql/schema.sql first.';
  end if;
end $$;

-- ═══ Part A · accounts updates 001–005 (every name schema-qualified) ═══════

-- 001 Item Master: optional brand per item
ALTER TABLE accounts_erp.items ADD COLUMN IF NOT EXISTS brand text;
CREATE INDEX IF NOT EXISTS idx_items_brand ON accounts_erp.items(business_id, brand);

-- 002 Bank credit <-> payment links (tags only; never changes journals or payments)
CREATE TABLE IF NOT EXISTS accounts_erp.bank_txn_links (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bank_txn_id uuid NOT NULL REFERENCES accounts_erp.bank_transactions(id) ON DELETE CASCADE,
  payment_id  uuid NOT NULL REFERENCES accounts_erp.payments(id) ON DELETE CASCADE,
  amount      numeric(12,2) NOT NULL CHECK (amount > 0),
  source      text NOT NULL DEFAULT 'manual',   -- 'auto' | 'manual' | 'import' | 'created'
  created_at  timestamptz DEFAULT now(),
  UNIQUE (bank_txn_id, payment_id)
);
CREATE INDEX IF NOT EXISTS idx_btl_bank_txn ON accounts_erp.bank_txn_links(bank_txn_id);
CREATE INDEX IF NOT EXISTS idx_btl_payment  ON accounts_erp.bank_txn_links(payment_id);
ALTER TABLE accounts_erp.bank_transactions ADD COLUMN IF NOT EXISTS link_dismissed boolean DEFAULT false;
ALTER TABLE accounts_erp.bank_transactions ADD COLUMN IF NOT EXISTS link_note text;

-- 003 Bank rows imported "on hold" until linked
ALTER TABLE accounts_erp.bank_transactions ADD COLUMN IF NOT EXISTS pending_link boolean DEFAULT false;

-- 004 Named / grouped bank rows
ALTER TABLE accounts_erp.bank_transactions ADD COLUMN IF NOT EXISTS group_name text;
ALTER TABLE accounts_erp.bank_transactions ADD COLUMN IF NOT EXISTS group_category text;

-- 005 Columns and tables the app already uses
ALTER TABLE accounts_erp.invoices ADD COLUMN IF NOT EXISTS proforma_number text;
ALTER TABLE accounts_erp.invoices ADD COLUMN IF NOT EXISTS party_gstin_snapshot text;

CREATE TABLE IF NOT EXISTS accounts_erp.audit_log (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid REFERENCES accounts_erp.businesses(id) ON DELETE CASCADE,
  user_email  text,
  action      text,
  table_name  text,
  record_id   uuid,
  summary     text,
  created_at  timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_audit_log_biz_time ON accounts_erp.audit_log(business_id, created_at DESC);

CREATE TABLE IF NOT EXISTS accounts_erp.gst_return_snapshots (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid REFERENCES accounts_erp.businesses(id) ON DELETE CASCADE,
  return_type text NOT NULL,
  period      text NOT NULL,
  status      text DEFAULT 'reviewed',
  payload     jsonb,
  created_at  timestamptz DEFAULT now(),
  updated_at  timestamptz DEFAULT now()
);
ALTER TABLE accounts_erp.gst_return_snapshots ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT now();
CREATE UNIQUE INDEX IF NOT EXISTS uidx_gst_return_snapshots
  ON accounts_erp.gst_return_snapshots (business_id, return_type, period);

-- Sales numbers unique per business; purchase bills unique per supplier
DROP INDEX IF EXISTS accounts_erp.uidx_invoices_number;
CREATE UNIQUE INDEX IF NOT EXISTS uidx_invoices_number_sale
  ON accounts_erp.invoices (business_id, invoice_number) WHERE type <> 'purchase';
CREATE UNIQUE INDEX IF NOT EXISTS uidx_invoices_number_purchase
  ON accounts_erp.invoices (business_id, party_id, invoice_number) WHERE type = 'purchase';

-- New tables need the API roles' access (same as the rest of accounts_erp)
GRANT ALL ON accounts_erp.bank_txn_links, accounts_erp.audit_log, accounts_erp.gst_return_snapshots TO anon, authenticated, service_role;

-- ═══ Part B · link with the operations app ═══════════════════════════════════
-- ═══════════════════════════════════════════════════════════════════════════
-- Link the Needle Point operations app (schema `ops`) with this accounts app
-- (schema `accounts_erp`). Both live in the same Supabase project.
--
-- Run ONCE in the SQL editor, after the operations app's ops_install.sql.
-- Safe to re-run. Touches only `ops` and `accounts_erp`.
--
-- What it sets up
--   • brands ⇄ client parties: linked, with GSTIN / state / address / PAN /
--     phone / email kept in sync both ways. The party keeps its own name
--     (your legal billing name); the brand keeps its short name.
--   • team members → employee parties (for payroll)
--   • invoices / challans / invoice lines remember which production order and
--     garment they came from; dispatches remember their invoice / challan
--   • salary expenses remember the employee + month (no double posting)
--   • views the operations app reads for billing status and linked parties
-- ═══════════════════════════════════════════════════════════════════════════

-- ── 1. Which accounts business is the operations business ─────────────────
CREATE TABLE IF NOT EXISTS accounts_erp.integration_settings (
  id              int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  ops_business_id uuid REFERENCES accounts_erp.businesses(id) ON DELETE SET NULL,
  updated_at      timestamptz DEFAULT now()
);
INSERT INTO accounts_erp.integration_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
ALTER TABLE accounts_erp.integration_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "integration_settings_all" ON accounts_erp.integration_settings;
CREATE POLICY "integration_settings_all" ON accounts_erp.integration_settings FOR ALL USING (true) WITH CHECK (true);

-- ── 2. Link columns ──────────────────────────────────────────────────────
ALTER TABLE accounts_erp.parties ADD COLUMN IF NOT EXISTS brand_id    uuid REFERENCES ops.brands(id)    ON DELETE SET NULL;
ALTER TABLE accounts_erp.parties ADD COLUMN IF NOT EXISTS employee_id uuid REFERENCES ops.employees(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uidx_parties_brand    ON accounts_erp.parties(business_id, brand_id)    WHERE brand_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uidx_parties_employee ON accounts_erp.parties(business_id, employee_id) WHERE employee_id IS NOT NULL;

-- ops_order_key identifies a production order: 'PO:<brand id>|<PO NUMBER>' for
-- garments sharing a PO number, or 'P:<product id>' for a garment without one.
-- Same rule as accounts_erp.ops_order_key() below and src/lib/opsLink.js.
ALTER TABLE accounts_erp.invoices          ADD COLUMN IF NOT EXISTS ops_order_key text;
ALTER TABLE accounts_erp.invoices          ADD COLUMN IF NOT EXISTS po_number     text;
ALTER TABLE accounts_erp.delivery_challans ADD COLUMN IF NOT EXISTS ops_order_key text;
ALTER TABLE accounts_erp.delivery_challans ADD COLUMN IF NOT EXISTS po_number     text;
ALTER TABLE accounts_erp.invoice_items     ADD COLUMN IF NOT EXISTS ops_product_id uuid REFERENCES ops.products(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_invoices_ops_order  ON accounts_erp.invoices(ops_order_key)          WHERE ops_order_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_challans_ops_order  ON accounts_erp.delivery_challans(ops_order_key) WHERE ops_order_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_inv_items_ops_prod  ON accounts_erp.invoice_items(ops_product_id)    WHERE ops_product_id IS NOT NULL;

ALTER TABLE ops.shipments ADD COLUMN IF NOT EXISTS invoice_id uuid REFERENCES accounts_erp.invoices(id)          ON DELETE SET NULL;
ALTER TABLE ops.shipments ADD COLUMN IF NOT EXISTS challan_id uuid REFERENCES accounts_erp.delivery_challans(id) ON DELETE SET NULL;

ALTER TABLE accounts_erp.expenses ADD COLUMN IF NOT EXISTS employee_id   uuid REFERENCES ops.employees(id) ON DELETE SET NULL;
ALTER TABLE accounts_erp.expenses ADD COLUMN IF NOT EXISTS payroll_month text;   -- 'YYYY-MM'
CREATE UNIQUE INDEX IF NOT EXISTS uidx_expenses_payroll ON accounts_erp.expenses(employee_id, payroll_month) WHERE payroll_month IS NOT NULL;

-- ── 3. Helpers ───────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION accounts_erp.ops_order_key(p_brand uuid, p_po text, p_product uuid)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN nullif(trim(coalesce(p_po, '')), '') IS NOT NULL
              THEN 'PO:' || coalesce(p_brand::text, 'none') || '|' || upper(trim(p_po))
              ELSE 'P:' || p_product::text END
$$;

-- "Cayani Apparel Pvt. Ltd." and "cayani apparel" compare equal.
CREATE OR REPLACE FUNCTION accounts_erp.norm_name(t text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT regexp_replace(
           regexp_replace(lower(coalesce(t, '')),
             '\m(pvt|private|ltd|limited|llp|inc|co|company|the|and|india|opc)\M', ' ', 'g'),
           '[^a-z0-9]', '', 'g')
$$;

-- Who may change links: the ops admin / owner once the lockdown is on;
-- anyone using the apps before it (everything is open then anyway).
CREATE OR REPLACE FUNCTION accounts_erp.can_manage_links() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = accounts_erp, ops AS $$
  SELECT ops.ops_is_admin() OR NOT ops.ops_locked()
$$;

-- An existing client party that is clearly the same as this brand: same GSTIN,
-- or the same name once "Pvt Ltd", punctuation etc. are ignored.
CREATE OR REPLACE FUNCTION accounts_erp.sure_party_for_brand(biz uuid, b ops.brands) RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT id FROM accounts_erp.parties
   WHERE business_id = biz AND brand_id IS NULL AND type = 'client'
     AND ((nullif(b.gstin, '') IS NOT NULL AND upper(gstin) = upper(b.gstin))
          OR (accounts_erp.norm_name(name) <> '' AND accounts_erp.norm_name(name) = accounts_erp.norm_name(b.name)))
   ORDER BY (nullif(b.gstin, '') IS NOT NULL AND upper(gstin) = upper(b.gstin)) DESC, created_at
   LIMIT 1
$$;

-- Copy billing details between a linked brand and party: blanks are filled
-- from the other side, never overwritten.
CREATE OR REPLACE FUNCTION accounts_erp.fill_link_blanks(p_party uuid, p_brand uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = accounts_erp, ops AS $$
BEGIN
  UPDATE ops.brands b SET
    gstin           = coalesce(nullif(b.gstin, ''), p.gstin),
    state           = coalesce(nullif(b.state, ''), p.state),
    billing_address = coalesce(nullif(b.billing_address, ''), p.address),
    email           = coalesce(nullif(b.email, ''), p.email),
    pan             = coalesce(nullif(b.pan, ''), p.pan),
    contact_phone   = coalesce(nullif(b.contact_phone, ''), p.phone)
  FROM accounts_erp.parties p WHERE p.id = p_party AND b.id = p_brand;
  UPDATE accounts_erp.parties p SET
    gstin   = coalesce(nullif(p.gstin, ''), nullif(b.gstin, '')),
    state   = coalesce(nullif(p.state, ''), nullif(b.state, '')),
    address = coalesce(nullif(p.address, ''), nullif(b.billing_address, '')),
    email   = coalesce(nullif(p.email, ''), nullif(b.email, '')),
    pan     = coalesce(nullif(p.pan, ''), nullif(b.pan, '')),
    phone   = coalesce(nullif(p.phone, ''), nullif(b.contact_phone, ''))
  FROM ops.brands b WHERE p.id = p_party AND b.id = p_brand;
END $$;

-- When a link is moved or removed, take back the details the brand only had
-- because of the old party, so they don't leak into the next party.
CREATE OR REPLACE FUNCTION accounts_erp.clear_copied(p_brand uuid, p_old_party uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = accounts_erp, ops AS $$
BEGIN
  PERFORM set_config('np.no_sync', '1', true);
  UPDATE ops.brands b SET
    gstin           = CASE WHEN b.gstin = p.gstin THEN NULL ELSE b.gstin END,
    state           = CASE WHEN b.state = p.state THEN NULL ELSE b.state END,
    billing_address = CASE WHEN b.billing_address = p.address THEN NULL ELSE b.billing_address END,
    email           = CASE WHEN b.email = p.email THEN NULL ELSE b.email END,
    pan             = CASE WHEN b.pan = p.pan THEN NULL ELSE b.pan END
  FROM accounts_erp.parties p WHERE p.id = p_old_party AND b.id = p_brand;
  PERFORM set_config('np.no_sync', '', true);
END $$;

-- ── 4. Brand ⇄ party sync ────────────────────────────────────────────────
-- New brand  → linked to the sure-match party, or a new client party is made.
-- Edited brand → its linked party gets the new billing details. An unlinked
-- brand is only linked when there's a sure match; otherwise it waits for you
-- in Accounts → Parties → Brand links (no duplicate parties).
-- pg_trigger_depth() stops the two triggers bouncing off each other.
CREATE OR REPLACE FUNCTION accounts_erp.sync_brand_to_party() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = accounts_erp, ops AS $$
DECLARE biz uuid; pid uuid; forced text;
BEGIN
  IF pg_trigger_depth() > 1 OR current_setting('np.no_sync', true) = '1' THEN RETURN NEW; END IF;
  SELECT ops_business_id INTO biz FROM accounts_erp.integration_settings WHERE id = 1;
  IF biz IS NULL THEN RETURN NEW; END IF;
  SELECT id INTO pid FROM accounts_erp.parties WHERE business_id = biz AND brand_id = NEW.id;
  IF pid IS NULL THEN
    forced := nullif(current_setting('np.link_party', true), '');   -- set by create_brand_from_party
    pid := coalesce(forced::uuid, accounts_erp.sure_party_for_brand(biz, NEW));
    IF pid IS NOT NULL THEN
      UPDATE accounts_erp.parties SET brand_id = NEW.id WHERE id = pid;
      PERFORM accounts_erp.fill_link_blanks(pid, NEW.id);
      RETURN NEW;
    END IF;
    IF TG_OP = 'INSERT' THEN
      INSERT INTO accounts_erp.parties (business_id, brand_id, name, type, phone, email, gstin, state, address, pan)
      VALUES (biz, NEW.id, NEW.name, 'client', NEW.contact_phone, NEW.email, nullif(NEW.gstin, ''), nullif(NEW.state, ''), nullif(NEW.billing_address, ''), nullif(NEW.pan, ''));
    END IF;
    RETURN NEW;
  END IF;
  UPDATE accounts_erp.parties SET
    phone   = coalesce(nullif(NEW.contact_phone, ''), phone),
    email   = coalesce(nullif(NEW.email, ''), email),
    gstin   = coalesce(nullif(NEW.gstin, ''), gstin),
    state   = coalesce(nullif(NEW.state, ''), state),
    address = coalesce(nullif(NEW.billing_address, ''), address),
    pan     = coalesce(nullif(NEW.pan, ''), pan)
  WHERE id = pid;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_brand_to_party ON ops.brands;
CREATE TRIGGER trg_brand_to_party AFTER INSERT OR UPDATE ON ops.brands
  FOR EACH ROW EXECUTE FUNCTION accounts_erp.sync_brand_to_party();

CREATE OR REPLACE FUNCTION accounts_erp.sync_party_to_brand() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = accounts_erp, ops AS $$
BEGIN
  IF pg_trigger_depth() > 1 OR NEW.brand_id IS NULL THEN RETURN NEW; END IF;
  UPDATE ops.brands SET
    gstin           = coalesce(nullif(NEW.gstin, ''), gstin),
    state           = coalesce(nullif(NEW.state, ''), state),
    billing_address = coalesce(nullif(NEW.address, ''), billing_address),
    email           = coalesce(nullif(NEW.email, ''), email),
    pan             = coalesce(nullif(NEW.pan, ''), pan),
    contact_phone   = coalesce(nullif(NEW.phone, ''), contact_phone)
  WHERE id = NEW.brand_id;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_party_to_brand ON accounts_erp.parties;
CREATE TRIGGER trg_party_to_brand AFTER UPDATE ON accounts_erp.parties
  FOR EACH ROW EXECUTE FUNCTION accounts_erp.sync_party_to_brand();

-- ── 5. Team member → employee party ──────────────────────────────────────
CREATE OR REPLACE FUNCTION accounts_erp.sync_employee_to_party() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = accounts_erp, ops AS $$
DECLARE biz uuid; pid uuid;
BEGIN
  SELECT ops_business_id INTO biz FROM accounts_erp.integration_settings WHERE id = 1;
  IF biz IS NULL THEN RETURN NEW; END IF;
  SELECT id INTO pid FROM accounts_erp.parties WHERE business_id = biz AND employee_id = NEW.id;
  IF pid IS NULL THEN
    SELECT id INTO pid FROM accounts_erp.parties
     WHERE business_id = biz AND employee_id IS NULL AND type = 'employee' AND lower(trim(name)) = lower(trim(NEW.name)) LIMIT 1;
    IF pid IS NOT NULL THEN UPDATE accounts_erp.parties SET employee_id = NEW.id WHERE id = pid; END IF;
  END IF;
  IF pid IS NULL THEN
    INSERT INTO accounts_erp.parties (business_id, employee_id, name, type, phone)
    VALUES (biz, NEW.id, NEW.name, 'employee', NEW.phone);
  ELSE
    UPDATE accounts_erp.parties SET name = NEW.name, phone = coalesce(nullif(NEW.phone, ''), phone) WHERE id = pid;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_employee_to_party ON ops.employees;
CREATE TRIGGER trg_employee_to_party AFTER INSERT OR UPDATE ON ops.employees
  FOR EACH ROW EXECUTE FUNCTION accounts_erp.sync_employee_to_party();

-- ── 6. Actions the apps call ─────────────────────────────────────────────
-- One-time setup (Accounts → Production Orders): picks the business, links
-- every brand that has a sure match and every team member. Returns
-- {linked, to_review}. Brands left to review show in Parties → Brand links.
DROP FUNCTION IF EXISTS accounts_erp.set_ops_business(uuid);
CREATE OR REPLACE FUNCTION accounts_erp.set_ops_business(biz uuid) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER SET search_path = accounts_erp, ops AS $$
DECLARE linked int; review int;
BEGIN
  IF NOT accounts_erp.can_manage_links() THEN RAISE EXCEPTION 'Only the admin can do this' USING errcode = 'P0001'; END IF;
  UPDATE accounts_erp.integration_settings SET ops_business_id = biz, updated_at = now() WHERE id = 1;
  UPDATE ops.brands SET name = name WHERE true;     -- links sure matches (never creates parties on update). 'WHERE true': Supabase rejects UPDATEs without a WHERE from the app
  UPDATE ops.employees SET name = name WHERE true;
  SELECT count(*) INTO linked FROM accounts_erp.parties WHERE business_id = biz AND brand_id IS NOT NULL;
  SELECT count(*) INTO review FROM ops.brands b
   WHERE NOT EXISTS (SELECT 1 FROM accounts_erp.parties p WHERE p.business_id = biz AND p.brand_id = b.id);
  RETURN json_build_object('linked', linked, 'to_review', review);
END $$;

-- Link a brand to a party (or move the link). Fills blanks both ways.
CREATE OR REPLACE FUNCTION accounts_erp.link_brand_party(p_brand uuid, p_party uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = accounts_erp, ops AS $$
DECLARE biz uuid; old uuid;
BEGIN
  IF NOT accounts_erp.can_manage_links() THEN RAISE EXCEPTION 'Only the admin can change links' USING errcode = 'P0001'; END IF;
  SELECT ops_business_id INTO biz FROM accounts_erp.integration_settings WHERE id = 1;
  SELECT id INTO old FROM accounts_erp.parties WHERE business_id = biz AND brand_id = p_brand;
  IF old = p_party THEN RETURN; END IF;
  IF old IS NOT NULL THEN PERFORM accounts_erp.clear_copied(p_brand, old); END IF;
  IF NOT EXISTS (SELECT 1 FROM accounts_erp.parties WHERE id = p_party AND business_id = biz AND type = 'client') THEN
    RAISE EXCEPTION 'That party is not a client of the operations business' USING errcode = 'P0001';
  END IF;
  UPDATE accounts_erp.parties SET brand_id = NULL WHERE business_id = biz AND brand_id = p_brand AND id <> p_party;
  UPDATE accounts_erp.parties SET brand_id = p_brand WHERE id = p_party;
  PERFORM accounts_erp.fill_link_blanks(p_party, p_brand);
END $$;

-- Brand → new client party (for a brand with no party yet).
CREATE OR REPLACE FUNCTION accounts_erp.create_party_for_brand(p_brand uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = accounts_erp, ops AS $$
DECLARE biz uuid; b ops.brands; pid uuid;
BEGIN
  IF NOT accounts_erp.can_manage_links() THEN RAISE EXCEPTION 'Only the admin can change links' USING errcode = 'P0001'; END IF;
  SELECT ops_business_id INTO biz FROM accounts_erp.integration_settings WHERE id = 1;
  SELECT * INTO b FROM ops.brands WHERE id = p_brand;
  SELECT id INTO pid FROM accounts_erp.parties WHERE business_id = biz AND brand_id = p_brand;
  IF pid IS NOT NULL THEN RETURN pid; END IF;
  INSERT INTO accounts_erp.parties (business_id, brand_id, name, type, phone, email, gstin, state, address, pan)
  VALUES (biz, b.id, b.name, 'client', b.contact_phone, b.email, nullif(b.gstin, ''), nullif(b.state, ''), nullif(b.billing_address, ''), nullif(b.pan, ''))
  RETURNING id INTO pid;
  RETURN pid;
END $$;

-- Client party → new brand in the operations app (for a client you bill but
-- who isn't set up for production yet). Returns the new brand id.
CREATE OR REPLACE FUNCTION accounts_erp.create_brand_from_party(p_party uuid, p_brand_name text DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = accounts_erp, ops AS $$
DECLARE p accounts_erp.parties; bid uuid;
BEGIN
  IF NOT accounts_erp.can_manage_links() THEN RAISE EXCEPTION 'Only the admin can change links' USING errcode = 'P0001'; END IF;
  SELECT * INTO p FROM accounts_erp.parties WHERE id = p_party;
  IF p.id IS NULL OR p.type <> 'client' THEN RAISE EXCEPTION 'Pick a client party' USING errcode = 'P0001'; END IF;
  IF p.brand_id IS NOT NULL THEN RETURN p.brand_id; END IF;
  PERFORM set_config('np.link_party', p_party::text, true);
  INSERT INTO ops.brands (name, contact_phone, email, gstin, state, billing_address, pan)
  VALUES (coalesce(nullif(trim(p_brand_name), ''), p.name), p.phone, p.email, p.gstin, p.state, p.address, p.pan)
  RETURNING id INTO bid;
  PERFORM set_config('np.link_party', '', true);
  RETURN bid;
END $$;

-- Remove a link (the brand then waits in Brand links until you link it again).
CREATE OR REPLACE FUNCTION accounts_erp.unlink_brand(p_brand uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = accounts_erp, ops AS $$
BEGIN
  IF NOT accounts_erp.can_manage_links() THEN RAISE EXCEPTION 'Only the admin can change links' USING errcode = 'P0001'; END IF;
  PERFORM accounts_erp.clear_copied(p_brand, id) FROM accounts_erp.parties WHERE brand_id = p_brand;
  UPDATE accounts_erp.parties SET brand_id = NULL WHERE brand_id = p_brand;
END $$;

GRANT EXECUTE ON FUNCTION accounts_erp.set_ops_business(uuid), accounts_erp.link_brand_party(uuid, uuid),
  accounts_erp.create_party_for_brand(uuid), accounts_erp.create_brand_from_party(uuid, text),
  accounts_erp.unlink_brand(uuid), accounts_erp.can_manage_links() TO anon, authenticated;

-- Client parties of the operations business, for the operations app's Brands
-- screen (shows "Billed as …" and lets the admin import a client as a brand).
-- Logged-in ops staff only once the lockdown is on.
CREATE OR REPLACE VIEW ops.billing_parties AS
SELECT p.id, p.name, p.gstin, p.state, p.phone, p.email, p.address, p.pan, p.brand_id
FROM accounts_erp.parties p
JOIN accounts_erp.integration_settings s ON s.id = 1 AND s.ops_business_id = p.business_id
WHERE p.type = 'client' AND (ops.ops_is_staff() OR NOT ops.ops_locked());
GRANT SELECT ON ops.billing_parties TO anon, authenticated;

-- ── 6. Views the operations app reads ────────────────────────────────────
-- One row per production order that has any accounting document.
CREATE OR REPLACE VIEW ops.order_billing AS
WITH docs AS (
  SELECT i.ops_order_key, i.id, i.status, i.total, i.type
  FROM accounts_erp.invoices i
  WHERE i.ops_order_key IS NOT NULL AND i.status <> 'cancelled' AND i.type = 'sale'
), paid AS (
  SELECT p.invoice_id, sum(p.amount) AS amt FROM accounts_erp.payments p GROUP BY p.invoice_id
)
SELECT d.ops_order_key,
       coalesce(sum(d.total) FILTER (WHERE d.status NOT IN ('proforma', 'draft')), 0) AS invoiced,
       coalesce(sum(d.total) FILTER (WHERE d.status = 'proforma'), 0)                 AS proforma_open,
       coalesce(sum(pd.amt), 0)                                                         AS received,
       count(*) FILTER (WHERE d.status NOT IN ('proforma', 'draft'))                    AS invoice_count,
       bool_or(d.status = 'proforma')                                                   AS has_proforma
FROM docs d LEFT JOIN paid pd ON pd.invoice_id = d.id
GROUP BY d.ops_order_key;

-- Document list per order (shown in the order's detail popup).
CREATE OR REPLACE VIEW ops.order_documents AS
SELECT i.ops_order_key, 'invoice'::text AS kind, i.id, i.invoice_number AS number, i.issue_date AS doc_date,
       i.status, i.total, coalesce((SELECT sum(p.amount) FROM accounts_erp.payments p WHERE p.invoice_id = i.id), 0) AS paid
FROM accounts_erp.invoices i WHERE i.ops_order_key IS NOT NULL AND i.type = 'sale'
UNION ALL
SELECT c.ops_order_key, 'challan', c.id, c.challan_number, c.challan_date, c.status, c.total, 0
FROM accounts_erp.delivery_challans c WHERE c.ops_order_key IS NOT NULL;

GRANT SELECT ON ops.order_billing, ops.order_documents TO anon, authenticated;
GRANT USAGE ON SCHEMA accounts_erp TO anon, authenticated;

-- ── 7. Proformas made from the operations app ────────────────────────────
-- Same rules as Accounts → Production Orders → "Proforma for advance":
-- one line per garment ("Name (STYLE) — S:40, M:60", or "— sample"), HSN
-- guessed from the garment name, the order's GST rate, CGST+SGST when the
-- client is in your state or IGST otherwise, total rounded to the rupee,
-- next PI-<FY>/<nnn> number for the business, due date from the brand's
-- payment terms. The proforma is a normal accounts document: edit, convert
-- or record the advance in the accounts app as usual.

-- Same keyword table as guessHSN() in the accounts app (first match wins).
CREATE OR REPLACE FUNCTION accounts_erp.guess_hsn(p_text text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT hsn FROM (VALUES
    (1,  '6109', ARRAY['t-shirt','tshirt','tee','tees','singlet']),
    (2,  '6110', ARRAY['hoodie','hoodies','sweatshirt','sweatshirts','pullover','jersey']),
    (3,  '6103', ARRAY['jogger','joggers','track pant','trackpants','knitted trouser','pants']),
    (4,  '6203', ARRAY['men jacket','mens jacket','men jeans','mens jeans']),
    (5,  '6204', ARRAY['women jacket','womens jacket','women jeans','womens jeans','women dress','womens dress']),
    (6,  '6201', ARRAY['jacket','jackets','overcoat','overcoats','coat','coats']),
    (7,  '6203', ARRAY['jean','jeans','denim trouser','cargo pant','cargo pants','men trouser','mens trouser','men short','mens short']),
    (8,  '6204', ARRAY['dress','dresses','skirt','skirts','women trouser','womens trouser','women short','womens short']),
    (9,  '6105', ARRAY['polo','polos','knit shirt','knitted shirt']),
    (10, '6205', ARRAY['shirt','shirts','overshirt','overshirts']),
    (11, '6505', ARRAY['cap','caps','bucket hat','beanie']),
    (12, '6115', ARRAY['sock','socks','hosiery']),
    (13, '6217', ARRAY['belt','belts']),
    (14, '4202', ARRAY['bag','bags','backpack','backpacks','tote bag','sling bag']),
    (15, '6107', ARRAY['underwear','brief','briefs','boxer','boxers']),
    (16, '5208', ARRAY['cotton fabric','woven fabric','cotton cloth']),
    (17, '6006', ARRAY['knitted fabric','knit fabric','jersey fabric'])
  ) t(ord, hsn, kws)
  WHERE EXISTS (SELECT 1 FROM unnest(kws) k WHERE position(k IN lower(coalesce(p_text, ''))) > 0)
  ORDER BY ord LIMIT 1
$$;

-- Who may make / print order documents from the operations app: the admin
-- and floor managers, you (owner email), the Telegram bot, or anyone before the lockdown.
CREATE OR REPLACE FUNCTION accounts_erp.can_bill_orders() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = accounts_erp, ops AS $$
  SELECT coalesce(ops.ops_role() IN ('admin', 'manager'), false) OR ops.ops_is_owner() OR NOT ops.ops_locked()
      OR coalesce(auth.role(), '') = 'service_role'   -- the Telegram bot (checks its own users)
$$;

-- ONE numbering rule for proformas, shared with the accounts app
-- (nextInvNum in accounts_app/src/lib/constants.js does exactly the same):
--   • style  = your main proforma series in Accounts ("PI/26-27/…" or "PI-26-27/…")
--   • number = highest proforma number used this financial year + 1, never
--              below 1001 (the series runs in the 1000s, like tax invoices)
--   • counts proforma numbers, converted invoices' old proforma numbers, and
--     PO numbers already given to operations orders, so nothing repeats
CREATE OR REPLACE FUNCTION accounts_erp.pi_parts(t text) RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
  -- 'PI/26-27/1001' → {'PI/', '26-27', '/', '1001'}
  SELECT regexp_match(upper(trim(coalesce(t, ''))), '^(PI[^0-9]*?)(\d{2}-\d{2})([/-])(\d+)$')
$$;

CREATE OR REPLACE FUNCTION accounts_erp.next_proforma_number() RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = accounts_erp, ops AS $$
DECLARE biz uuid; d date; fy text; top int; pre text := 'PI-'; sep text := '/'; style text[];
BEGIN
  IF NOT accounts_erp.can_bill_orders() THEN RAISE EXCEPTION 'Not allowed' USING errcode = 'P0001'; END IF;
  SELECT ops_business_id INTO biz FROM accounts_erp.integration_settings WHERE id = 1;
  d := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  fy := CASE WHEN extract(month FROM d) >= 4
             THEN to_char(d, 'YY') || '-' || lpad(((extract(year FROM d)::int + 1) % 100)::text, 2, '0')
             ELSE lpad(((extract(year FROM d)::int - 1) % 100)::text, 2, '0') || '-' || to_char(d, 'YY') END;
  -- style: the proforma with the highest number in the newest year in Accounts
  -- (so a stray low number like PI-26-27/110 doesn't change the style)
  SELECT x INTO style FROM (
    SELECT accounts_erp.pi_parts(invoice_number) x FROM accounts_erp.invoices WHERE business_id = biz AND type <> 'purchase'
    UNION ALL SELECT accounts_erp.pi_parts(proforma_number) FROM accounts_erp.invoices WHERE business_id = biz AND type <> 'purchase'
  ) s WHERE x IS NOT NULL ORDER BY x[2] DESC, (x[4])::int DESC LIMIT 1;
  IF style IS NOT NULL THEN pre := style[1]; sep := style[3]; END IF;
  -- number: highest used this FY anywhere (either style), at least 1000
  SELECT max((x[4])::int) INTO top FROM (
    SELECT accounts_erp.pi_parts(invoice_number) x FROM accounts_erp.invoices WHERE business_id = biz AND type <> 'purchase'
    UNION ALL SELECT accounts_erp.pi_parts(proforma_number) FROM accounts_erp.invoices WHERE business_id = biz AND type <> 'purchase'
    UNION ALL SELECT accounts_erp.pi_parts(po_number) FROM ops.products
  ) n WHERE x IS NOT NULL AND x[2] = fy;
  RETURN pre || fy || sep || (greatest(coalesce(top, 0), 1000) + 1)::text;
END $$;

ALTER TABLE ops.products ADD COLUMN IF NOT EXISTS converted_from    uuid REFERENCES ops.products(id) ON DELETE SET NULL;
ALTER TABLE ops.products ADD COLUMN IF NOT EXISTS sample_fee_adjust numeric;
CREATE OR REPLACE FUNCTION accounts_erp.create_order_proforma(p_order_key text) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER SET search_path = accounts_erp, ops AS $$
DECLARE
  biz uuid; b accounts_erp.businesses; br ops.brands; pt accounts_erp.parties;
  existing accounts_erp.invoices; inv_id uuid; num text; fy text; d date; seq int;
  intra boolean; r record; qty numeric; rate numeric; gst numeric; label text; sizes text;
  taxable numeric; tx numeric; sub numeric := 0; c_tot numeric := 0; s_tot numeric := 0; i_tot numeric := 0;
  po text; n_lines int := 0; adj numeric := 0; grand numeric;
BEGIN
  IF NOT accounts_erp.can_bill_orders() THEN RAISE EXCEPTION 'Only the admin or a floor manager can make proformas' USING errcode = 'P0001'; END IF;
  SELECT ops_business_id INTO biz FROM accounts_erp.integration_settings WHERE id = 1;
  IF biz IS NULL THEN RAISE EXCEPTION 'The accounts link isn''t set up yet: Accounts → Production Orders → One-time setup' USING errcode = 'P0001'; END IF;
  SELECT * INTO b FROM accounts_erp.businesses WHERE id = biz;

  -- the order's garments
  IF NOT EXISTS (SELECT 1 FROM ops.products p WHERE accounts_erp.ops_order_key(p.brand_id, p.po_number, p.id) = p_order_key) THEN
    RAISE EXCEPTION 'Order not found' USING errcode = 'P0001';
  END IF;

  SELECT * INTO br FROM ops.brands WHERE id = (SELECT brand_id FROM ops.products WHERE accounts_erp.ops_order_key(brand_id, po_number, id) = p_order_key LIMIT 1);
  SELECT * INTO pt FROM accounts_erp.parties WHERE business_id = biz AND brand_id = br.id;
  IF pt.id IS NULL THEN
    RAISE EXCEPTION '% isn''t linked to a client in Accounts yet: link it in Accounts → Parties → Brand links', coalesce(br.name, 'This brand') USING errcode = 'P0001';
  END IF;

  -- already has one? hand that back instead of making a second
  SELECT * INTO existing FROM accounts_erp.invoices
   WHERE ops_order_key = p_order_key AND type = 'sale' AND status = 'proforma' ORDER BY created_at DESC LIMIT 1;
  IF existing.id IS NOT NULL THEN
    RETURN json_build_object('id', existing.id, 'number', existing.invoice_number, 'total', existing.total, 'existing', true);
  END IF;
  IF EXISTS (SELECT 1 FROM accounts_erp.invoices WHERE ops_order_key = p_order_key AND type = 'sale' AND status NOT IN ('cancelled', 'proforma')) THEN
    RAISE EXCEPTION 'This order already has a tax invoice, so no proforma was made' USING errcode = 'P0001';
  END IF;

  -- number: the order's PO when it's a PI number not used yet (orders made
  -- with the suggested PO), otherwise the next PI-<FY>/<nnn>.
  d := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  PERFORM pg_advisory_xact_lock(hashtext('np-proforma-' || biz::text));
  po := nullif(upper(trim(coalesce((SELECT po_number FROM ops.products WHERE accounts_erp.ops_order_key(brand_id, po_number, id) = p_order_key AND nullif(trim(po_number), '') IS NOT NULL LIMIT 1), ''))), '');
  -- the PO is used only when it's a PI number in the main series (1001+),
  -- not taken by another document in either style (PI/… or PI-…)
  IF accounts_erp.pi_parts(po) IS NOT NULL AND (accounts_erp.pi_parts(po))[4]::int > 1000 AND NOT EXISTS (
       SELECT 1 FROM accounts_erp.invoices i WHERE i.business_id = biz AND i.type <> 'purchase'
         AND ((accounts_erp.pi_parts(i.invoice_number))[2:4] = (accounts_erp.pi_parts(po))[2:4]
           OR (accounts_erp.pi_parts(i.proforma_number))[2:4] = (accounts_erp.pi_parts(po))[2:4])) THEN
    num := po;
  ELSE
    num := accounts_erp.next_proforma_number();
  END IF;

  -- CGST+SGST inside your state, IGST otherwise (same test as the accounts app)
  intra := b.state IS NOT NULL AND pt.state IS NOT NULL
       AND regexp_replace(regexp_replace(lower(b.state), '\s+', '', 'g'), '\(.*\)', '')
         = regexp_replace(regexp_replace(lower(pt.state), '\s+', '', 'g'), '\(.*\)', '');
  INSERT INTO accounts_erp.invoices (business_id, party_id, invoice_number, type, status, issue_date, due_date, notes,
                                     discount_percent, discount_amount, subtotal, cgst_amount, sgst_amount, igst_amount, tax_amount, total,
                                     is_interstate, ops_order_key, po_number)
  VALUES (biz, pt.id, num, 'sale', 'proforma', d,
          CASE WHEN coalesce(br.payment_terms_days, 0) > 0 THEN d + br.payment_terms_days END,
          CASE WHEN po IS NOT NULL AND po <> num THEN 'Against PO ' || po ELSE '' END,
          0, 0, 0, 0, 0, 0, 0, 0, NOT intra, p_order_key, po)
  RETURNING id INTO inv_id;

  FOR r IN SELECT * FROM ops.products WHERE accounts_erp.ops_order_key(brand_id, po_number, id) = p_order_key ORDER BY created_at, id LOOP
    IF r.status = 'sampling' THEN
      qty := 1; sizes := 'sample';
    ELSE
      SELECT coalesce(sum(quantity), 0) INTO qty FROM ops.product_sizes WHERE product_id = r.id;
      SELECT string_agg(lbl || ':' || q, ', ' ORDER BY (lbl = 'Mixed'), first) INTO sizes FROM (
        SELECT CASE WHEN upper(coalesce(size_label, 'MIXED')) = 'MIXED' THEN 'Mixed' ELSE size_label END lbl, sum(quantity) q, min(created_at) first
        FROM ops.product_sizes WHERE product_id = r.id GROUP BY 1 HAVING sum(quantity) > 0) s;
      IF sizes LIKE 'Mixed:%' AND position(',' IN sizes) = 0 THEN sizes := ''; END IF;   -- sizes not decided yet: just the quantity
    END IF;
    CONTINUE WHEN qty <= 0;
    rate := coalesce(r.price_per_piece, 0);
    gst := coalesce(r.gst_rate, 5);
    label := r.name || CASE WHEN nullif(r.style_code, '') IS NOT NULL THEN ' (' || r.style_code || ')' ELSE '' END
                    || CASE WHEN coalesce(sizes, '') <> '' THEN ' — ' || sizes ELSE '' END;
    taxable := round(qty * rate, 2);
    tx := round(taxable * gst / 100, 2);
    INSERT INTO accounts_erp.invoice_items (invoice_id, description, hsn_code, quantity, unit_price, discount_percent, tax_percent,
                                            taxable_amount, cgst_amount, sgst_amount, igst_amount, amount, ops_product_id)
    VALUES (inv_id, label, accounts_erp.guess_hsn(r.name), qty, rate, 0, gst, taxable,
            CASE WHEN intra THEN round(tx / 2, 2) ELSE 0 END, CASE WHEN intra THEN tx - round(tx / 2, 2) ELSE 0 END,
            CASE WHEN intra THEN 0 ELSE tx END, taxable + tx, r.id);
    sub := sub + taxable;
    IF intra THEN c_tot := c_tot + round(tx / 2, 2); s_tot := s_tot + tx - round(tx / 2, 2); ELSE i_tot := i_tot + tx; END IF;
    n_lines := n_lines + 1;
  END LOOP;
  IF n_lines = 0 THEN RAISE EXCEPTION 'This order has no quantities yet, so there is nothing to put on a proforma' USING errcode = 'P0001'; END IF;

  UPDATE accounts_erp.invoices SET subtotal = sub, cgst_amount = c_tot, sgst_amount = s_tot, igst_amount = i_tot,
         tax_amount = c_tot + s_tot + i_tot, total = round(sub + c_tot + s_tot + i_tot)
   WHERE id = inv_id;

  -- A production order made from an approved sample: the sample fee the brand already paid is
  -- shown as an amount already paid (the GST figures above are not changed).
  SELECT coalesce(sum(sample_fee_adjust), 0) INTO adj FROM ops.products
   WHERE accounts_erp.ops_order_key(brand_id, po_number, id) = p_order_key;
  IF adj > 0 THEN
    grand := round(sub + c_tot + s_tot + i_tot);
    UPDATE accounts_erp.invoices
       SET notes = concat_ws(E'\n', nullif(notes, ''),
             'Less: sample fee already paid ₹' || to_char(round(adj), 'FM99,99,99,990')
             || ' → balance payable ₹' || to_char(greatest(grand - round(adj), 0), 'FM99,99,99,990'))
     WHERE id = inv_id;
  END IF;
  RETURN json_build_object('id', inv_id, 'number', num, 'total', round(sub + c_tot + s_tot + i_tot), 'existing', false,
                           'missing_rates', EXISTS (SELECT 1 FROM ops.products WHERE accounts_erp.ops_order_key(brand_id, po_number, id) = p_order_key AND coalesce(price_per_piece, 0) = 0));
END $$;

-- Everything needed to print an order's proforma / invoice in the same
-- format as the accounts app. Staff, you, or the brand's own portal login.
CREATE OR REPLACE FUNCTION accounts_erp.order_document_print(p_invoice uuid) RETURNS json
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = accounts_erp, ops AS $$
DECLARE inv accounts_erp.invoices;
BEGIN
  SELECT * INTO inv FROM accounts_erp.invoices WHERE id = p_invoice AND ops_order_key IS NOT NULL AND type = 'sale';
  IF inv.id IS NULL THEN RAISE EXCEPTION 'Document not found' USING errcode = 'P0001'; END IF;
  IF NOT (accounts_erp.can_bill_orders()
          OR (ops.ops_role() = 'client' AND EXISTS (SELECT 1 FROM ops.products p WHERE p.brand_id = ops.ops_brand()
                AND accounts_erp.ops_order_key(p.brand_id, p.po_number, p.id) = inv.ops_order_key))) THEN
    RAISE EXCEPTION 'Not allowed' USING errcode = 'P0001';
  END IF;
  RETURN json_build_object(
    'invoice',  to_jsonb(inv),
    'items',    coalesce((SELECT jsonb_agg(to_jsonb(it)) FROM accounts_erp.invoice_items it WHERE it.invoice_id = inv.id), '[]'::jsonb),
    'party',    (SELECT to_jsonb(p) FROM accounts_erp.parties p WHERE p.id = inv.party_id),
    'business', (SELECT to_jsonb(b) - 'tally_ledger_map' FROM accounts_erp.businesses b WHERE b.id = inv.business_id),
    'payments', coalesce((SELECT jsonb_agg(to_jsonb(pm) ORDER BY pm.payment_date) FROM accounts_erp.payments pm WHERE pm.invoice_id = inv.id), '[]'::jsonb));
END $$;

GRANT EXECUTE ON FUNCTION accounts_erp.guess_hsn(text), accounts_erp.can_bill_orders(), accounts_erp.next_proforma_number(), accounts_erp.pi_parts(text),
  accounts_erp.create_order_proforma(text), accounts_erp.order_document_print(uuid) TO anon, authenticated;

-- ── 8. Deleting orders from the operations app (admin only) ──────────────
-- Deletes garments with their sizes, photos, work logs, dispatches and samples.
-- Safety with Accounts:
--   • a tax invoice or delivery challan for the order → refused (cancel it in Accounts first)
--   • a proforma with an advance recorded → refused (handle the advance in Accounts first)
--   • a proforma without payments → only with p_cancel_proformas = true; it is
--     marked cancelled (number kept), exactly like Cancel in the accounts app.
-- When only some garments of a PO are deleted, the order's documents stay as they are.
CREATE OR REPLACE FUNCTION ops.ops_delete_order(p_product_ids uuid[], p_cancel_proformas boolean DEFAULT false) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ops, accounts_erp AS $$
DECLARE keys text[]; whole text[]; k text; blocked text; pfs text[]; paid text; n int;
BEGIN
  IF NOT (coalesce(ops.ops_role() = 'admin', false) OR ops.ops_is_owner()) THEN
    RAISE EXCEPTION 'Only the admin can delete orders' USING errcode = 'P0001';
  END IF;
  SELECT array_agg(DISTINCT accounts_erp.ops_order_key(brand_id, po_number, id)) INTO keys FROM ops.products WHERE id = ANY(p_product_ids);
  IF keys IS NULL THEN RAISE EXCEPTION 'Order not found' USING errcode = 'P0001'; END IF;
  -- orders that disappear completely
  SELECT coalesce(array_agg(kk), '{}') INTO whole FROM unnest(keys) kk
   WHERE NOT EXISTS (SELECT 1 FROM ops.products p WHERE accounts_erp.ops_order_key(p.brand_id, p.po_number, p.id) = kk AND NOT (p.id = ANY(p_product_ids)));

  SELECT string_agg(invoice_number, ', ') INTO blocked FROM accounts_erp.invoices
   WHERE type = 'sale' AND status NOT IN ('proforma', 'cancelled', 'draft')
     AND (ops_order_key = ANY(whole) OR id IN (SELECT invoice_id FROM accounts_erp.invoice_items WHERE ops_product_id = ANY(p_product_ids)));
  IF blocked IS NOT NULL THEN
    RAISE EXCEPTION 'This order has tax invoice % in Accounts. Cancel or delete the invoice there first.', blocked USING errcode = 'P0001';
  END IF;
  SELECT string_agg(challan_number, ', ') INTO blocked FROM accounts_erp.delivery_challans
   WHERE status <> 'cancelled' AND ops_order_key = ANY(whole);
  IF blocked IS NOT NULL THEN
    RAISE EXCEPTION 'This order has delivery challan % in Accounts. Cancel it there first.', blocked USING errcode = 'P0001';
  END IF;

  SELECT array_agg(invoice_number ORDER BY invoice_number) INTO pfs FROM accounts_erp.invoices
   WHERE type = 'sale' AND status = 'proforma' AND ops_order_key = ANY(whole);
  IF pfs IS NOT NULL THEN
    SELECT string_agg(DISTINCT i.invoice_number, ', ') INTO paid FROM accounts_erp.invoices i JOIN accounts_erp.payments pm ON pm.invoice_id = i.id
     WHERE i.type = 'sale' AND i.status = 'proforma' AND i.ops_order_key = ANY(whole);
    IF paid IS NOT NULL THEN
      RAISE EXCEPTION 'An advance is recorded on proforma %. Move or delete that payment in Accounts first.', paid USING errcode = 'P0001';
    END IF;
    IF NOT p_cancel_proformas THEN
      RETURN json_build_object('needs_confirm', true, 'proformas', pfs);
    END IF;
    UPDATE accounts_erp.invoices SET status = 'cancelled'
     WHERE type = 'sale' AND status = 'proforma' AND ops_order_key = ANY(whole);
  END IF;

  DELETE FROM ops.products WHERE id = ANY(p_product_ids);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN json_build_object('deleted', n, 'cancelled', coalesce(pfs, '{}'), 'partial', cardinality(whole) < cardinality(keys));
END $$;
GRANT EXECUTE ON FUNCTION ops.ops_delete_order(uuid[], boolean) TO anon, authenticated;

-- ── 9. One business: link Needle Point automatically ─────────────────────
-- The accounts app runs a single business. If the link isn't set yet, use the
-- business called Needle Point (or the only/first one) and link brands + team.
DO $$ DECLARE biz uuid; BEGIN
  IF (SELECT ops_business_id FROM accounts_erp.integration_settings WHERE id = 1) IS NULL THEN
    SELECT id INTO biz FROM accounts_erp.businesses ORDER BY (name ~* 'needle\s*point') DESC, created_at, id LIMIT 1;
    IF biz IS NOT NULL THEN
      UPDATE accounts_erp.integration_settings SET ops_business_id = biz, updated_at = now() WHERE id = 1;
      UPDATE ops.brands SET name = name WHERE true;        -- links sure matches
      UPDATE ops.employees SET name = name WHERE true;     -- team → employee parties
    END IF;
  END IF;
END $$;

-- ── 10. Expenses from the Telegram bot ───────────────────────────────────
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

-- ── 11. Never book the same bank money twice ─────────────────────────────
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

-- ── 12. Journal Health: pairs marked "Not a double" ──────────────────────
CREATE TABLE IF NOT EXISTS accounts_erp.reviewed_doubles (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  journal_a  uuid NOT NULL REFERENCES accounts_erp.journal_entries(id) ON DELETE CASCADE,
  journal_b  uuid NOT NULL REFERENCES accounts_erp.journal_entries(id) ON DELETE CASCADE,
  note       text,
  created_at timestamptz DEFAULT now(),
  UNIQUE (journal_a, journal_b)
);
-- Supabase turns row-level security on for new tables; allow the app like integration_settings
ALTER TABLE accounts_erp.reviewed_doubles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "reviewed_doubles_all" ON accounts_erp.reviewed_doubles;
CREATE POLICY "reviewed_doubles_all" ON accounts_erp.reviewed_doubles FOR ALL USING (true) WITH CHECK (true);
GRANT ALL ON accounts_erp.reviewed_doubles TO anon, authenticated, service_role;

-- ── 13. Today: morning brief, evening close, Home's Today panel ─────────
-- Everything that needs you, plus the day's and month's numbers.
CREATE OR REPLACE FUNCTION ops.np_today(p_today date DEFAULT NULL)
RETURNS json LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ops, accounts_erp, public AS $$
DECLARE
  d date := coalesce(p_today, (now() AT TIME ZONE 'Asia/Kolkata')::date);
  day_start timestamptz := (coalesce(p_today, (now() AT TIME ZONE 'Asia/Kolkata')::date)::timestamp AT TIME ZONE 'Asia/Kolkata');
  m0 date := date_trunc('month', coalesce(p_today, (now() AT TIME ZONE 'Asia/Kolkata')::date))::date;
  lm0 date; lm_same date;
  biz uuid; doubles int := 0; out json;
BEGIN
  IF NOT (NOT ops.ops_locked() OR ops.ops_is_admin()
          OR coalesce(current_setting('request.jwt.claims', true)::json->>'role', '') = 'service_role'
          OR current_user IN ('postgres', 'service_role')) THEN
    RAISE EXCEPTION 'Only the admin can see this' USING errcode = 'P0001';
  END IF;
  lm0 := (m0 - interval '1 month')::date;
  lm_same := lm0 + (d - m0);                              -- same day-of-month last month
  SELECT ops_business_id INTO biz FROM accounts_erp.integration_settings WHERE id = 1;

  -- possible doubles: a bank-import entry + your own entry for the same bank money (see FIX_bank_double_entries.sql)
  BEGIN
    SELECT count(*) INTO doubles FROM accounts_erp.journal_entries b
    WHERE b.source = 'bank_import' AND (biz IS NULL OR b.business_id = biz) AND NOT accounts_erp.is_reversed(b.id)
      AND EXISTS (SELECT 1 FROM accounts_erp.journal_entries e
                  WHERE e.business_id = b.business_id AND coalesce(e.source, '') NOT IN ('bank_import', 'reversal')
                    AND e.entry_date BETWEEN b.entry_date - 3 AND b.entry_date + 3
                    AND NOT accounts_erp.is_reversed(e.id) AND NOT accounts_erp.entry_has_bank_row(e.id)
                    AND accounts_erp.bank_move(e.id, e.business_id) <> 0
                    AND abs(accounts_erp.bank_move(e.id, e.business_id) - accounts_erp.bank_move(b.id, b.business_id)) < 0.01);
  EXCEPTION WHEN undefined_function THEN doubles := 0;
  END;

  WITH open_orders AS (
    SELECT p.id, p.name, p.po_number, p.due_date, p.stage, p.status, p.created_at, br.name AS brand,
           (SELECT max(changed_at) FROM ops.stage_history h WHERE h.product_id = p.id) AS stage_since,
           (SELECT coalesce(sum(quantity), 0) FROM ops.product_sizes s WHERE s.product_id = p.id) AS qty,
           (SELECT coalesce(sum(quantity), 0) FROM ops.shipments s WHERE s.product_id = p.id) AS shipped
    FROM ops.products p LEFT JOIN ops.brands br ON br.id = p.brand_id
    WHERE coalesce(p.status, '') NOT IN ('completed', 'on_hold') AND coalesce(p.stage, '') <> 'packed'
      AND NOT coalesce(p.client_request, false)
  ),
  stage_pct AS (SELECT * , CASE stage WHEN 'cutting' THEN 10 WHEN 'printing_embroidery' THEN 30 WHEN 'stitching' THEN 55
                                       WHEN 'qc' THEN 80 WHEN 'packed' THEN 100 ELSE 0 END AS pct FROM open_orders),
  money_due AS (
    SELECT i.id, i.invoice_number, i.status, i.issue_date, i.due_date, i.total, pt.name AS party,
           i.total - coalesce((SELECT sum(amount) FROM accounts_erp.payments pay WHERE pay.invoice_id = i.id), 0) AS due
    FROM accounts_erp.invoices i LEFT JOIN accounts_erp.parties pt ON pt.id = i.party_id
    WHERE i.type = 'sale' AND i.status NOT IN ('paid', 'cancelled', 'draft') AND (biz IS NULL OR i.business_id = biz)
  )
  SELECT json_build_object(
    'date', d,
    'late', (SELECT coalesce(json_agg(x ORDER BY x.due_date), '[]') FROM (SELECT id, name, po_number, brand, due_date, stage, qty, pct, d - due_date AS days_late FROM stage_pct WHERE due_date < d) x),
    'due_week', (SELECT coalesce(json_agg(x ORDER BY x.due_date), '[]') FROM (SELECT id, name, po_number, brand, due_date, stage, qty, pct FROM stage_pct WHERE due_date BETWEEN d AND d + 7) x),
    'stuck', (SELECT coalesce(json_agg(x ORDER BY x.days DESC), '[]') FROM (
               SELECT id, name, po_number, brand, stage, (d - (stage_since AT TIME ZONE 'Asia/Kolkata')::date) AS days FROM stage_pct
               WHERE stage_since IS NOT NULL AND (d - (stage_since AT TIME ZONE 'Asia/Kolkata')::date) >= 4 AND stage IN ('qc', 'stitching', 'printing_embroidery')
               ORDER BY 6 DESC LIMIT 5) x),
    'requests', (SELECT coalesce(json_agg(x), '[]') FROM (SELECT p.id, p.name, br.name AS brand, p.due_date,
                   (SELECT coalesce(sum(quantity), 0) FROM ops.product_sizes s WHERE s.product_id = p.id) AS qty
                 FROM ops.products p LEFT JOIN ops.brands br ON br.id = p.brand_id WHERE coalesce(p.client_request, false)) x),
    'unpaid_proformas', (SELECT coalesce(json_agg(x ORDER BY x.days DESC), '[]') FROM (
               SELECT id, invoice_number, party, due, d - issue_date AS days FROM money_due
               WHERE status = 'proforma' AND due > 0.5 AND issue_date <= d - 7 AND issue_date >= d - 90 ORDER BY d - issue_date DESC LIMIT 5) x),
    'expected_week', (SELECT json_build_object('amount', coalesce(sum(due), 0), 'count', count(*)) FROM money_due
                      WHERE due > 0.5 AND (coalesce(due_date, issue_date + 7) BETWEEN d - 30 AND d + 7)),
    'bank', (SELECT json_build_object(
               'balance', coalesce((SELECT sum(coalesce(opening_balance, 0)) FROM accounts_erp.bank_accounts WHERE biz IS NULL OR business_id = biz), 0)
                        + coalesce((SELECT sum(CASE WHEN t.type = 'credit' THEN t.amount ELSE -t.amount END) FROM accounts_erp.bank_transactions t
                                    JOIN accounts_erp.bank_accounts ba ON ba.id = t.bank_account_id WHERE biz IS NULL OR ba.business_id = biz), 0),
               'as_of', (SELECT max(t.txn_date) FROM accounts_erp.bank_transactions t JOIN accounts_erp.bank_accounts ba ON ba.id = t.bank_account_id WHERE biz IS NULL OR ba.business_id = biz),
               'to_link', (SELECT count(*) FROM accounts_erp.bank_transactions t JOIN accounts_erp.bank_accounts ba ON ba.id = t.bank_account_id
                           WHERE (biz IS NULL OR ba.business_id = biz) AND coalesce(t.pending_link, false) AND NOT coalesce(t.link_dismissed, false)),
               'to_link_amount', (SELECT coalesce(sum(t.amount), 0) FROM accounts_erp.bank_transactions t JOIN accounts_erp.bank_accounts ba ON ba.id = t.bank_account_id
                           WHERE (biz IS NULL OR ba.business_id = biz) AND coalesce(t.pending_link, false) AND NOT coalesce(t.link_dismissed, false)))),
    'doubles', doubles,
    'day', json_build_object(
       'work', (SELECT coalesce(json_object_agg(work_type, q), '{}') FROM (SELECT work_type, sum(quantity) q FROM ops.work_logs WHERE logged_at >= day_start AND logged_at < day_start + interval '1 day' GROUP BY 1) w),
       'rejected', (SELECT coalesce(sum(rejected_qty), 0) FROM ops.work_logs WHERE logged_at >= day_start AND logged_at < day_start + interval '1 day'),
       'dispatched', (SELECT coalesce(sum(quantity), 0) FROM ops.shipments WHERE dispatched_at >= day_start AND dispatched_at < day_start + interval '1 day'),
       'dispatched_orders', (SELECT count(DISTINCT product_id) FROM ops.shipments WHERE dispatched_at >= day_start AND dispatched_at < day_start + interval '1 day'),
       'money_in', (SELECT coalesce(sum(pay.amount), 0) FROM accounts_erp.payments pay JOIN accounts_erp.invoices i ON i.id = pay.invoice_id
                    WHERE pay.payment_date = d AND i.type = 'sale' AND (biz IS NULL OR i.business_id = biz)),
       'money_out', (SELECT coalesce(sum(amount), 0) FROM accounts_erp.expenses WHERE expense_date = d AND (biz IS NULL OR business_id = biz)),
       'expenses', (SELECT count(*) FROM accounts_erp.expenses WHERE expense_date = d AND (biz IS NULL OR business_id = biz)),
       'to_tag', (SELECT coalesce(json_agg(x ORDER BY x.created_at), '[]') FROM (
                    SELECT id, amount, payee, description, created_at, logged_by FROM accounts_erp.expenses
                    WHERE expense_date = d AND category = 'Miscellaneous' AND coalesce(description, '') = '' AND (biz IS NULL OR business_id = biz) LIMIT 8) x)),
    'month', json_build_object(
       'pieces', (SELECT coalesce(sum(quantity), 0) FROM ops.work_logs WHERE work_type = 'stitching' AND logged_at >= (m0::timestamp AT TIME ZONE 'Asia/Kolkata') AND logged_at < day_start + interval '1 day'),
       'pieces_last', (SELECT coalesce(sum(quantity), 0) FROM ops.work_logs WHERE work_type = 'stitching' AND logged_at >= (lm0::timestamp AT TIME ZONE 'Asia/Kolkata') AND logged_at < ((lm_same + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')),
       'shipped_orders', (SELECT count(DISTINCT product_id) FROM ops.shipments WHERE dispatched_at >= (m0::timestamp AT TIME ZONE 'Asia/Kolkata') AND dispatched_at < day_start + interval '1 day'),
       'shipped_orders_last', (SELECT count(DISTINCT product_id) FROM ops.shipments WHERE dispatched_at >= (lm0::timestamp AT TIME ZONE 'Asia/Kolkata') AND dispatched_at < ((lm_same + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')),
       'billed', (SELECT coalesce(sum(total), 0) FROM accounts_erp.invoices WHERE type = 'sale' AND status NOT IN ('proforma', 'cancelled', 'draft') AND issue_date BETWEEN m0 AND d AND (biz IS NULL OR business_id = biz)),
       'billed_last', (SELECT coalesce(sum(total), 0) FROM accounts_erp.invoices WHERE type = 'sale' AND status NOT IN ('proforma', 'cancelled', 'draft') AND issue_date BETWEEN lm0 AND lm_same AND (biz IS NULL OR business_id = biz))),
    'closes', (SELECT value FROM ops.ops_settings WHERE key = 'day_closes')
  ) INTO out;
  RETURN out;
END $$;

-- "Close the day": remembered per date (who closed it); returns the streak of days closed in a row.
CREATE OR REPLACE FUNCTION ops.np_close_day(p_by text, p_day date DEFAULT NULL)
RETURNS json LANGUAGE plpgsql SECURITY DEFINER SET search_path = ops, public AS $$
DECLARE d date := coalesce(p_day, (now() AT TIME ZONE 'Asia/Kolkata')::date); v jsonb; already text; streak int := 0; x date;
BEGIN
  IF NOT (NOT ops.ops_locked() OR ops.ops_is_admin()
          OR coalesce(current_setting('request.jwt.claims', true)::json->>'role', '') = 'service_role'
          OR current_user IN ('postgres', 'service_role')) THEN
    RAISE EXCEPTION 'Only the admin can close the day' USING errcode = 'P0001';
  END IF;
  SELECT value::jsonb INTO v FROM ops.ops_settings WHERE key = 'day_closes';
  v := coalesce(v, '{}'::jsonb);
  already := v->>d::text;
  IF already IS NULL THEN
    v := v || jsonb_build_object(d::text, coalesce(nullif(p_by, ''), 'someone'));
    -- keep about a year
    v := (SELECT coalesce(jsonb_object_agg(k, val), '{}'::jsonb) FROM jsonb_each(v) e(k, val) WHERE k::date > d - 400);
    INSERT INTO ops.ops_settings (key, value, updated_at) VALUES ('day_closes', v, now())
      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now();
  END IF;
  x := d;
  WHILE v ? x::text LOOP streak := streak + 1; x := x - 1; END LOOP;
  RETURN json_build_object('streak', streak, 'already_by', already);
END $$;

-- Re-tag an expense's category from the evening close, keeping its journal entry right.
CREATE OR REPLACE FUNCTION accounts_erp.bot_set_expense_category(p_id uuid, p_category text)
RETURNS json LANGUAGE plpgsql SECURITY DEFINER SET search_path = accounts_erp, public AS $$
DECLARE e accounts_erp.expenses; acct_name text; new_acct uuid; jid uuid;
BEGIN
  SELECT * INTO e FROM accounts_erp.expenses WHERE id = p_id;
  IF e.id IS NULL THEN RAISE EXCEPTION 'That expense is gone'; END IF;
  UPDATE accounts_erp.expenses SET category = p_category WHERE id = e.id;
  acct_name := CASE p_category
    WHEN 'Raw Materials' THEN 'Raw Materials' WHEN 'Job work' THEN 'Job Work' WHEN 'Wages & Salaries' THEN 'Wages'
    WHEN 'Rent' THEN 'Rent' WHEN 'Utilities' THEN 'Utilities' WHEN 'Shipping & Freight' THEN 'Shipping'
    WHEN 'Marketing' THEN 'Marketing' WHEN 'Software' THEN 'Software' WHEN 'Travel' THEN 'Travel'
    WHEN 'Equipment' THEN 'Fixed Assets' ELSE 'Miscellaneous' END;
  SELECT id INTO new_acct FROM accounts_erp.accounts WHERE business_id = e.business_id AND name ILIKE '%' || acct_name || '%' ORDER BY code LIMIT 1;
  SELECT id INTO jid FROM accounts_erp.journal_entries WHERE source = 'expense' AND source_id = e.id LIMIT 1;
  IF jid IS NOT NULL AND new_acct IS NOT NULL THEN
    UPDATE accounts_erp.journal_lines SET account_id = new_acct, narration = p_category WHERE journal_id = jid AND type = 'debit';
    UPDATE accounts_erp.journal_entries SET description = p_category || coalesce(' — ' || nullif(e.description, ''), '') WHERE id = jid;
  END IF;
  RETURN json_build_object('id', e.id, 'category', p_category, 'journal_updated', jid IS NOT NULL AND new_acct IS NOT NULL);
END $$;

REVOKE ALL ON FUNCTION accounts_erp.bot_set_expense_category(uuid, text) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION accounts_erp.bot_set_expense_category(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION ops.np_today(date), ops.np_close_day(text, date) TO anon, authenticated, service_role;

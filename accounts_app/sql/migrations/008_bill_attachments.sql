-- 008 · Supplier bill files on purchase bills ("Read a supplier bill" on Purchase Bills)
-- Safe to run more than once.

-- 1. Where the uploaded PDF / photo is kept for each bill (path in the private bucket below)
ALTER TABLE accounts_erp.invoices ADD COLUMN IF NOT EXISTS attachment_path text;

-- 2. The private bucket the app already uses for expense receipts; bills go under bills/
INSERT INTO storage.buckets (id, name, public)
VALUES ('expense-attachments', 'expense-attachments', false)
ON CONFLICT (id) DO NOTHING;

-- 3. Let the app upload, open (by short-lived link) and remove files in that bucket only.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = 'np attachments read') THEN
    CREATE POLICY "np attachments read" ON storage.objects FOR SELECT TO anon, authenticated USING (bucket_id = 'expense-attachments');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = 'np attachments upload') THEN
    CREATE POLICY "np attachments upload" ON storage.objects FOR INSERT TO anon, authenticated WITH CHECK (bucket_id = 'expense-attachments');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = 'np attachments delete') THEN
    CREATE POLICY "np attachments delete" ON storage.objects FOR DELETE TO anon, authenticated USING (bucket_id = 'expense-attachments');
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';

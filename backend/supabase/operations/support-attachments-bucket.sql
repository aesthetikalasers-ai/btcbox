-- Run intentionally in approved staging first; this bucket must never be public.
-- Add no storage.objects policies that permit anon/authenticated access.
BEGIN;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('support-attachments', 'support-attachments', false, 716800,
        ARRAY['image/jpeg', 'image/png', 'image/webp'])
ON CONFLICT (id) DO UPDATE
SET name = EXCLUDED.name, public = false, file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

-- Guard against broad permissions that were added for another bucket.
-- This restricts regular clients only; the server service role bypasses RLS.
DROP POLICY IF EXISTS btcbox_support_attachments_no_direct_access ON storage.objects;
CREATE POLICY btcbox_support_attachments_no_direct_access
ON storage.objects AS RESTRICTIVE
FOR ALL TO anon, authenticated
USING (bucket_id <> 'support-attachments')
WITH CHECK (bucket_id <> 'support-attachments');

COMMIT;

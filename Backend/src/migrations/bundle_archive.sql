-- Soft archive support for promo bundles and packages.
ALTER TABLE public.promo_bundles
  ADD COLUMN IF NOT EXISTS is_archived boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS promo_bundles_is_archived_idx
  ON public.promo_bundles (is_archived);

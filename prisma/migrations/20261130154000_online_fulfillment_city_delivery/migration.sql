-- Additive, backward-compatible migration: support 同城跑腿 (fulfillment_type='city', logistics_type=2).
-- Note: online_fulfillment_authorizations has an immutability trigger on UPDATE/DELETE,
-- so existing rows keep fulfillment_type/delivery_provider as NULL (interpreted as legacy express/pickup by method).

ALTER TABLE online_fulfillment_authorizations
  ADD COLUMN IF NOT EXISTS fulfillment_type TEXT,
  ADD COLUMN IF NOT EXISTS delivery_provider TEXT;

DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT conname, pg_get_constraintdef(oid) AS def
    FROM pg_constraint
    WHERE conrelid = 'online_fulfillment_authorizations'::regclass
      AND contype = 'c'
  LOOP
    IF c.def LIKE '%carrier_code%' AND c.def LIKE '%tracking_no%' THEN
      EXECUTE format('ALTER TABLE online_fulfillment_authorizations DROP CONSTRAINT %I', c.conname);
    END IF;
  END LOOP;
END $$;

ALTER TABLE online_fulfillment_authorizations
  ADD CONSTRAINT online_fulfillment_authorizations_mode_check CHECK (
    (method = 'PICKUP'
      AND (fulfillment_type IS NULL OR fulfillment_type = 'pickup')
      AND carrier_code IS NULL AND delivery_provider IS NULL AND tracking_no IS NULL)
    OR
    (method = 'DELIVERY'
      AND (fulfillment_type IS NULL OR fulfillment_type = 'express')
      AND carrier_code IS NOT NULL AND carrier_code ~ '^[A-Za-z0-9_-]{1,40}$'
      AND tracking_no IS NOT NULL AND tracking_no ~ '^[A-Za-z0-9_-]{1,80}$'
      AND (delivery_provider IS NULL OR length(delivery_provider) BETWEEN 1 AND 80))
    OR
    (method = 'DELIVERY'
      AND fulfillment_type = 'city'
      AND carrier_code IS NULL
      AND delivery_provider IS NOT NULL AND length(delivery_provider) BETWEEN 1 AND 80
      AND (tracking_no IS NULL OR length(tracking_no) BETWEEN 1 AND 80))
  );

DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT conname, pg_get_constraintdef(oid) AS def
    FROM pg_constraint
    WHERE conrelid = 'online_wechat_shipping_sync'::regclass
      AND contype = 'c'
  LOOP
    IF (c.def LIKE '%logistics_type%' AND c.def LIKE '%tracking_no%')
       OR (c.def LIKE '%delivery_id%' AND c.def LIKE '%FAILED%') THEN
      EXECUTE format('ALTER TABLE online_wechat_shipping_sync DROP CONSTRAINT %I', c.conname);
    END IF;
  END LOOP;
END $$;

ALTER TABLE online_wechat_shipping_sync
  ADD CONSTRAINT online_wechat_shipping_sync_mode_check CHECK (
    (method = 'DELIVERY' AND logistics_type = 1
      AND tracking_no IS NOT NULL AND length(tracking_no) BETWEEN 1 AND 128)
    OR
    (method = 'DELIVERY' AND logistics_type = 2
      AND delivery_id IS NULL AND tracking_no IS NULL)
    OR
    (method = 'PICKUP' AND logistics_type = 4
      AND delivery_id IS NULL AND tracking_no IS NULL)
  ),
  ADD CONSTRAINT online_wechat_shipping_sync_express_delivery_id_check CHECK (
    method <> 'DELIVERY' OR logistics_type <> 1 OR delivery_id IS NOT NULL OR status = 'FAILED'
  );

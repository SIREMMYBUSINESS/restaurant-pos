-- Market configuration, tax-inclusive pricing and payment-method adapter metadata.
-- Existing rows retain their current USD/exclusive-tax behavior unless explicitly configured.

ALTER TABLE businesses ADD COLUMN country_code TEXT NOT NULL DEFAULT 'XX'
  CHECK (length(country_code) = 2);
ALTER TABLE businesses ADD COLUMN currency_decimals INTEGER NOT NULL DEFAULT 2
  CHECK (currency_decimals BETWEEN 0 AND 4);
ALTER TABLE businesses ADD COLUMN market_pack_version TEXT NOT NULL DEFAULT '1';

ALTER TABLE outlets ADD COLUMN currency_decimals INTEGER NOT NULL DEFAULT 2
  CHECK (currency_decimals BETWEEN 0 AND 4);
ALTER TABLE outlets ADD COLUMN tax_mode TEXT NOT NULL DEFAULT 'exclusive'
  CHECK (tax_mode IN ('inclusive','exclusive'));
ALTER TABLE outlets ADD COLUMN default_tax_rate_bps INTEGER NOT NULL DEFAULT 0
  CHECK (default_tax_rate_bps BETWEEN 0 AND 10000);
ALTER TABLE outlets ADD COLUMN tax_name TEXT NOT NULL DEFAULT 'Tax';
ALTER TABLE outlets ADD COLUMN tax_registered INTEGER NOT NULL DEFAULT 0
  CHECK (tax_registered IN (0,1));
ALTER TABLE outlets ADD COLUMN tax_registration_number TEXT;
ALTER TABLE outlets ADD COLUMN service_charge_bps INTEGER NOT NULL DEFAULT 0
  CHECK (service_charge_bps BETWEEN 0 AND 10000);
ALTER TABLE outlets ADD COLUMN service_charge_taxable INTEGER NOT NULL DEFAULT 1
  CHECK (service_charge_taxable IN (0,1));

-- Per-item rates already exist as tax_rate_bps. The label is snapshotted per sale line.
ALTER TABLE menu_items ADD COLUMN tax_name TEXT NOT NULL DEFAULT 'Tax';
-- NULL inherits the outlet default; an explicit zero is a valid zero-rated override.
ALTER TABLE menu_items ADD COLUMN tax_rate_override_bps INTEGER
  CHECK (tax_rate_override_bps IS NULL OR tax_rate_override_bps BETWEEN 0 AND 10000);
ALTER TABLE order_lines ADD COLUMN tax_name_snapshot TEXT NOT NULL DEFAULT 'Tax';

-- Order totals use subtotal + service charge - discount for inclusive tax,
-- and subtotal + service charge + tax - discount for exclusive tax.
ALTER TABLE orders ADD COLUMN tax_mode TEXT NOT NULL DEFAULT 'exclusive'
  CHECK (tax_mode IN ('inclusive','exclusive'));
ALTER TABLE orders ADD COLUMN service_charge_minor INTEGER NOT NULL DEFAULT 0
  CHECK (service_charge_minor >= 0);
ALTER TABLE orders ADD COLUMN market_country_code_snapshot TEXT NOT NULL DEFAULT 'XX'
  CHECK (length(market_country_code_snapshot) = 2);
ALTER TABLE orders ADD COLUMN market_pack_version_snapshot TEXT NOT NULL DEFAULT '1';
ALTER TABLE orders ADD COLUMN tax_registration_number_snapshot TEXT;

CREATE TABLE order_taxes (
  business_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  tax_name_snapshot TEXT NOT NULL,
  rate_bps INTEGER NOT NULL CHECK (rate_bps BETWEEN 0 AND 10000),
  taxable_net_minor INTEGER NOT NULL CHECK (taxable_net_minor >= 0),
  tax_minor INTEGER NOT NULL CHECK (tax_minor >= 0),
  PRIMARY KEY (business_id, order_id, tax_name_snapshot, rate_bps),
  FOREIGN KEY (business_id, order_id) REFERENCES orders(business_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_order_taxes_order ON order_taxes(business_id, order_id);

CREATE TABLE business_payment_methods (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  code TEXT NOT NULL,
  label TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('cash','mobile_money','card','other')),
  adapter_key TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (business_id, id),
  UNIQUE (business_id, code),
  FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE RESTRICT
);
CREATE INDEX idx_business_payment_methods_enabled
  ON business_payment_methods(business_id, enabled, kind);

-- Provider references are idempotency evidence: a wallet transaction cannot be recorded twice.
CREATE UNIQUE INDEX uq_payment_provider_reference
  ON payments(business_id, provider, provider_reference)
  WHERE provider_reference IS NOT NULL;

-- Preserve the recorded method code separately from its tender category.
-- `provider` on payments stores the adapter key; `provider_reference` stores the provider/staff reference.
ALTER TABLE payments ADD COLUMN payment_method_code TEXT;

-- Once recorded, provider identity and reference are financial facts too.
DROP TRIGGER IF EXISTS trg_recorded_payment_financial_fields_immutable;
CREATE TRIGGER trg_recorded_payment_financial_fields_immutable
BEFORE UPDATE OF business_id, id, order_id, amount_minor, currency, method,
                 provider, provider_reference, payment_method_code,
                 idempotency_key, received_by ON payments
WHEN OLD.status = 'recorded'
BEGIN
  SELECT RAISE(ABORT, 'recorded payment financial fields are immutable');
END;

CREATE TRIGGER trg_payment_method_configuration_insert
BEFORE INSERT ON payments
WHEN NEW.payment_method_code IS NOT NULL
 AND NOT EXISTS (
   SELECT 1 FROM business_payment_methods m
   WHERE m.business_id = NEW.business_id
     AND m.code = NEW.payment_method_code
     AND m.kind = NEW.method
     AND m.adapter_key = NEW.provider
     AND m.enabled = 1
 )
BEGIN
  SELECT RAISE(ABORT, 'payment method is not enabled or does not match its adapter');
END;
CREATE TRIGGER trg_payment_method_configuration_update
BEFORE UPDATE OF business_id, method, provider, payment_method_code ON payments
WHEN NEW.payment_method_code IS NOT NULL
 AND NOT EXISTS (
   SELECT 1 FROM business_payment_methods m
   WHERE m.business_id = NEW.business_id
     AND m.code = NEW.payment_method_code
     AND m.kind = NEW.method
     AND m.adapter_key = NEW.provider
     AND m.enabled = 1
 )
BEGIN
  SELECT RAISE(ABORT, 'payment method is not enabled or does not match its adapter');
END;

ALTER TABLE receipt_issuances ADD COLUMN tax_mode_snapshot TEXT NOT NULL DEFAULT 'exclusive'
  CHECK (tax_mode_snapshot IN ('inclusive','exclusive'));
ALTER TABLE receipt_issuances ADD COLUMN currency_decimals_snapshot INTEGER NOT NULL DEFAULT 2
  CHECK (currency_decimals_snapshot BETWEEN 0 AND 4);
ALTER TABLE receipt_issuances ADD COLUMN tax_registration_number_snapshot TEXT;
ALTER TABLE receipt_issuances ADD COLUMN tax_minor_snapshot INTEGER NOT NULL DEFAULT 0
  CHECK (tax_minor_snapshot >= 0);
ALTER TABLE receipt_issuances ADD COLUMN total_minor_snapshot INTEGER NOT NULL DEFAULT 0
  CHECK (total_minor_snapshot >= 0);
ALTER TABLE receipt_issuances ADD COLUMN currency_snapshot TEXT NOT NULL DEFAULT 'USD';

-- Replace the original total formula with one that distinguishes inclusive and exclusive tax.
DROP TRIGGER IF EXISTS trg_order_total_consistency_insert;
DROP TRIGGER IF EXISTS trg_order_total_consistency_update;
CREATE TRIGGER trg_order_total_consistency_insert
BEFORE INSERT ON orders
BEGIN
  SELECT CASE WHEN NEW.total_minor <> NEW.subtotal_minor + NEW.service_charge_minor
    + CASE WHEN NEW.tax_mode = 'exclusive' THEN NEW.tax_minor ELSE 0 END
    - NEW.discount_minor
    THEN RAISE(ABORT, 'order total does not match tax mode and components') END;
END;
CREATE TRIGGER trg_order_total_consistency_update
BEFORE UPDATE OF subtotal_minor, tax_minor, discount_minor, total_minor,
                 tax_mode, service_charge_minor ON orders
BEGIN
  SELECT CASE WHEN NEW.total_minor <> NEW.subtotal_minor + NEW.service_charge_minor
    + CASE WHEN NEW.tax_mode = 'exclusive' THEN NEW.tax_minor ELSE 0 END
    - NEW.discount_minor
    THEN RAISE(ABORT, 'order total does not match tax mode and components') END;
END;

-- Tax configuration and tax breakdown become immutable once a recorded tender exists.
DROP TRIGGER IF EXISTS trg_paid_order_totals_immutable;
CREATE TRIGGER trg_paid_order_totals_immutable
BEFORE UPDATE OF currency, subtotal_minor, tax_minor, discount_minor, total_minor,
                 tax_mode, service_charge_minor, market_country_code_snapshot,
                 market_pack_version_snapshot, tax_registration_number_snapshot ON orders
WHEN EXISTS (
  SELECT 1 FROM payments p
  WHERE p.business_id = OLD.business_id
    AND p.order_id = OLD.id
    AND p.status = 'recorded'
)
BEGIN
  SELECT RAISE(ABORT, 'order totals and tax snapshots cannot change after recorded payment');
END;

CREATE TRIGGER trg_paid_order_tax_insert_guard
BEFORE INSERT ON order_taxes
WHEN EXISTS (
  SELECT 1 FROM payments p
  WHERE p.business_id = NEW.business_id
    AND p.order_id = NEW.order_id
    AND p.status = 'recorded'
)
BEGIN
  SELECT RAISE(ABORT, 'tax breakdown cannot change after recorded payment');
END;
CREATE TRIGGER trg_paid_order_tax_update_guard
BEFORE UPDATE ON order_taxes
WHEN EXISTS (
  SELECT 1 FROM payments p
  WHERE p.business_id = OLD.business_id
    AND p.order_id = OLD.order_id
    AND p.status = 'recorded'
)
BEGIN
  SELECT RAISE(ABORT, 'tax breakdown cannot change after recorded payment');
END;
CREATE TRIGGER trg_paid_order_tax_delete_guard
BEFORE DELETE ON order_taxes
WHEN EXISTS (
  SELECT 1 FROM payments p
  WHERE p.business_id = OLD.business_id
    AND p.order_id = OLD.order_id
    AND p.status = 'recorded'
)
BEGIN
  SELECT RAISE(ABORT, 'tax breakdown cannot change after recorded payment');
END;

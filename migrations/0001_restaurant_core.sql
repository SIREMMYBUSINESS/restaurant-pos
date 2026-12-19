PRAGMA foreign_keys = ON;

CREATE TABLE businesses (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  default_currency TEXT NOT NULL DEFAULT 'USD',
  timezone TEXT NOT NULL DEFAULT 'UTC',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','closed')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE outlets (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  name TEXT NOT NULL,
  code TEXT NOT NULL,
  address_json TEXT,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  currency TEXT NOT NULL DEFAULT 'USD',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (business_id, id),
  UNIQUE (business_id, code),
  FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE RESTRICT
);

CREATE TABLE staff_users (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  email TEXT,
  role TEXT NOT NULL CHECK (role IN ('owner','manager','cashier','waiter','kitchen')),
  pin_hash TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (business_id, id),
  UNIQUE (business_id, email),
  FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE RESTRICT
);

CREATE TABLE staff_outlet_access (
  business_id TEXT NOT NULL,
  staff_user_id TEXT NOT NULL,
  outlet_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (business_id, staff_user_id, outlet_id),
  FOREIGN KEY (business_id, staff_user_id) REFERENCES staff_users(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, outlet_id) REFERENCES outlets(business_id, id) ON DELETE CASCADE
);

CREATE TABLE menu_categories (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  outlet_id TEXT,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  PRIMARY KEY (business_id, id),
  FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, outlet_id) REFERENCES outlets(business_id, id) ON DELETE RESTRICT
);

CREATE TABLE menu_items (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  sku TEXT,
  name TEXT NOT NULL,
  description TEXT,
  price_minor INTEGER NOT NULL CHECK (price_minor >= 0),
  tax_rate_bps INTEGER NOT NULL DEFAULT 0 CHECK (tax_rate_bps BETWEEN 0 AND 10000),
  preparation_station TEXT NOT NULL DEFAULT 'kitchen' CHECK (preparation_station IN ('kitchen','bar','other')),
  track_stock INTEGER NOT NULL DEFAULT 0 CHECK (track_stock IN (0,1)),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (business_id, id),
  UNIQUE (business_id, sku),
  FOREIGN KEY (business_id, category_id) REFERENCES menu_categories(business_id, id) ON DELETE RESTRICT
);

CREATE TABLE modifier_groups (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  name TEXT NOT NULL,
  min_select INTEGER NOT NULL DEFAULT 0 CHECK (min_select >= 0),
  max_select INTEGER NOT NULL DEFAULT 1 CHECK (max_select >= min_select),
  required INTEGER NOT NULL DEFAULT 0 CHECK (required IN (0,1)),
  PRIMARY KEY (business_id, id),
  FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE RESTRICT
);

CREATE TABLE modifier_options (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  name TEXT NOT NULL,
  price_delta_minor INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  PRIMARY KEY (business_id, id),
  FOREIGN KEY (business_id, group_id) REFERENCES modifier_groups(business_id, id) ON DELETE RESTRICT
);

CREATE TABLE item_modifier_groups (
  business_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  modifier_group_id TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (business_id, item_id, modifier_group_id),
  FOREIGN KEY (business_id, item_id) REFERENCES menu_items(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, modifier_group_id) REFERENCES modifier_groups(business_id, id) ON DELETE RESTRICT
);

CREATE TABLE dining_tables (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  outlet_id TEXT NOT NULL,
  name TEXT NOT NULL,
  area TEXT,
  capacity INTEGER NOT NULL DEFAULT 2 CHECK (capacity > 0),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  PRIMARY KEY (business_id, id),
  UNIQUE (business_id, outlet_id, name),
  FOREIGN KEY (business_id, outlet_id) REFERENCES outlets(business_id, id) ON DELETE RESTRICT
);

CREATE TABLE orders (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  outlet_id TEXT NOT NULL,
  client_uuid TEXT NOT NULL,
  order_number TEXT NOT NULL,
  order_type TEXT NOT NULL CHECK (order_type IN ('dine_in','takeaway','delivery')),
  dining_table_id TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','submitted','partially_paid','paid','voided')),
  currency TEXT NOT NULL,
  subtotal_minor INTEGER NOT NULL CHECK (subtotal_minor >= 0),
  tax_minor INTEGER NOT NULL CHECK (tax_minor >= 0),
  discount_minor INTEGER NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
  total_minor INTEGER NOT NULL CHECK (total_minor >= 0),
  notes TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (business_id, id),
  UNIQUE (business_id, client_uuid),
  UNIQUE (business_id, outlet_id, order_number),
  FOREIGN KEY (business_id, outlet_id) REFERENCES outlets(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, dining_table_id) REFERENCES dining_tables(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, created_by) REFERENCES staff_users(business_id, id) ON DELETE RESTRICT
);

CREATE TABLE order_lines (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  item_name_snapshot TEXT NOT NULL,
  sku_snapshot TEXT,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price_minor INTEGER NOT NULL CHECK (unit_price_minor >= 0),
  tax_rate_bps INTEGER NOT NULL DEFAULT 0 CHECK (tax_rate_bps BETWEEN 0 AND 10000),
  line_total_minor INTEGER NOT NULL CHECK (line_total_minor >= 0),
  preparation_station TEXT NOT NULL DEFAULT 'kitchen' CHECK (preparation_station IN ('kitchen','bar','other')),
  kitchen_status TEXT NOT NULL DEFAULT 'queued' CHECK (kitchen_status IN ('queued','preparing','ready','served','cancelled')),
  notes TEXT,
  PRIMARY KEY (business_id, id),
  FOREIGN KEY (business_id, order_id) REFERENCES orders(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, item_id) REFERENCES menu_items(business_id, id) ON DELETE RESTRICT
);

CREATE TABLE order_line_modifiers (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  order_line_id TEXT NOT NULL,
  option_id TEXT NOT NULL,
  option_name_snapshot TEXT NOT NULL,
  price_delta_minor INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (business_id, id),
  FOREIGN KEY (business_id, order_line_id) REFERENCES order_lines(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, option_id) REFERENCES modifier_options(business_id, id) ON DELETE RESTRICT
);

CREATE TABLE payments (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('cash','card','mobile_money','other')),
  status TEXT NOT NULL DEFAULT 'recorded' CHECK (status IN ('pending','recorded','failed','voided','refunded')),
  provider TEXT,
  provider_reference TEXT,
  idempotency_key TEXT NOT NULL,
  received_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (business_id, id),
  UNIQUE (business_id, idempotency_key),
  FOREIGN KEY (business_id, order_id) REFERENCES orders(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, received_by) REFERENCES staff_users(business_id, id) ON DELETE RESTRICT
);

CREATE TABLE audit_events (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  outlet_id TEXT,
  actor_user_id TEXT,
  event_type TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (business_id, id),
  FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, outlet_id) REFERENCES outlets(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, actor_user_id) REFERENCES staff_users(business_id, id) ON DELETE RESTRICT
);

CREATE INDEX idx_menu_items_category ON menu_items(business_id, category_id, active);
CREATE INDEX idx_orders_outlet_status_created ON orders(business_id, outlet_id, status, created_at);
CREATE INDEX idx_order_lines_order ON order_lines(business_id, order_id);
CREATE INDEX idx_payments_order ON payments(business_id, order_id, status);
CREATE INDEX idx_audit_events_business_created ON audit_events(business_id, created_at);

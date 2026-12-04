CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE TABLE IF NOT EXISTS users (id uuid PRIMARY KEY, email text NOT NULL UNIQUE, password_hash text NOT NULL, role text NOT NULL CHECK (role IN ('master','store_admin')), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS stores (id uuid PRIMARY KEY, name text NOT NULL, slug text NOT NULL UNIQUE, origin text NOT NULL UNIQUE, api_key text NOT NULL UNIQUE, active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS store_members (store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY (store_id,user_id));
CREATE TABLE IF NOT EXISTS categories (id uuid PRIMARY KEY, store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE, name text NOT NULL, description text NOT NULL DEFAULT '', image_url text NOT NULL DEFAULT '', active boolean NOT NULL DEFAULT true, sort_order integer NOT NULL DEFAULT 0, low_stock_threshold integer NOT NULL DEFAULT 0 CHECK (low_stock_threshold BETWEEN 0 AND 999), price_inquiry_message text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE categories ADD COLUMN IF NOT EXISTS low_stock_threshold integer NOT NULL DEFAULT 0 CHECK (low_stock_threshold BETWEEN 0 AND 999);
ALTER TABLE categories ADD COLUMN IF NOT EXISTS price_inquiry_message text NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS brands (id uuid PRIMARY KEY, store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE, name text NOT NULL, description text NOT NULL DEFAULT '', image_url text NOT NULL DEFAULT '', active boolean NOT NULL DEFAULT true, sort_order integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS brands_store_name_unique_idx ON brands(store_id, lower(name));
CREATE TABLE IF NOT EXISTS products (id uuid PRIMARY KEY, store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE, category_id uuid NOT NULL REFERENCES categories(id) ON DELETE RESTRICT, name text NOT NULL, description text NOT NULL DEFAULT '', details_html text NOT NULL DEFAULT '', price numeric(14,2) NOT NULL CHECK (price >= 0), previous_price numeric(14,2), image_url text NOT NULL DEFAULT '', gallery jsonb NOT NULL DEFAULT '[]', active boolean NOT NULL DEFAULT true, available boolean NOT NULL DEFAULT true, featured boolean NOT NULL DEFAULT false, badge text NOT NULL DEFAULT '', sku text NOT NULL DEFAULT '', stock integer, low_stock_threshold integer CHECK (low_stock_threshold BETWEEN 0 AND 999), price_inquiry_message text NOT NULL DEFAULT '', fallback text NOT NULL DEFAULT '🛍️', sort_order integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE products ADD COLUMN IF NOT EXISTS low_stock_threshold integer CHECK (low_stock_threshold BETWEEN 0 AND 999);
ALTER TABLE products ADD COLUMN IF NOT EXISTS price_inquiry_message text NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS details_html text NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS brand text NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS visible_in_store boolean NOT NULL DEFAULT true;
ALTER TABLE products ADD COLUMN IF NOT EXISTS track_inventory boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS inventory_movements (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE, product_id uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE, type text NOT NULL CHECK (type IN ('initial','purchase','adjustment','sale','return')), quantity integer NOT NULL, stock_after integer NOT NULL, note text NOT NULL DEFAULT '', reference text NOT NULL DEFAULT '', created_by uuid REFERENCES users(id) ON DELETE SET NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS inventory_movements_product_created_idx ON inventory_movements(product_id, created_at DESC);
CREATE TABLE IF NOT EXISTS store_settings (store_id uuid PRIMARY KEY REFERENCES stores(id) ON DELETE CASCADE, data jsonb NOT NULL DEFAULT '{}', updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS categories_store_order_idx ON categories(store_id, sort_order);
CREATE INDEX IF NOT EXISTS products_store_active_order_idx ON products(store_id, active, sort_order);
CREATE INDEX IF NOT EXISTS store_members_user_idx ON store_members(user_id);

-- Point of sale data uses snapshots and intentionally avoids cascading FKs to
-- the catalog: the generic catalog save path truncates/reloads those tables.
CREATE TABLE IF NOT EXISTS pos_sellers (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL,
  username text NOT NULL,
  name text NOT NULL,
  password_hash text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (username)
);
CREATE TABLE IF NOT EXISTS pos_customers (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL,
  name text NOT NULL,
  document_type text NOT NULL DEFAULT '',
  document text NOT NULL DEFAULT '',
  document_key text NOT NULL DEFAULT '',
  phone text NOT NULL DEFAULT '',
  email text NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS pos_customers_store_document_unique_idx ON pos_customers(store_id, document_key) WHERE document_key <> '';
CREATE INDEX IF NOT EXISTS pos_customers_store_name_idx ON pos_customers(store_id, lower(name));
CREATE TABLE IF NOT EXISTS pos_sales_counters (
  store_id uuid PRIMARY KEY,
  last_number integer NOT NULL DEFAULT 0 CHECK (last_number >= 0)
);
CREATE TABLE IF NOT EXISTS pos_sales (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL,
  number text NOT NULL,
  client_request_id uuid NOT NULL,
  seller_id uuid NOT NULL,
  seller_name text NOT NULL,
  customer_id uuid,
  customer jsonb NOT NULL,
  total bigint NOT NULL CHECK (total >= 0),
  total_units integer NOT NULL CHECK (total_units >= 0),
  payment_method text NOT NULL CHECK (payment_method IN ('cash','card','transfer','nequi','daviplata')),
  amount_received bigint NOT NULL CHECK (amount_received >= 0),
  change_amount bigint NOT NULL CHECK (change_amount >= 0),
  payment_reference text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'completed' CHECK (status IN ('completed','voided')),
  voided_at timestamptz,
  voided_by_id uuid,
  voided_by_name text NOT NULL DEFAULT '',
  void_reason text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (store_id, number),
  UNIQUE (store_id, client_request_id)
);
CREATE INDEX IF NOT EXISTS pos_sales_store_created_idx ON pos_sales(store_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS pos_sales_store_seller_created_idx ON pos_sales(store_id, seller_id, created_at DESC);
CREATE TABLE IF NOT EXISTS pos_sale_items (
  id uuid PRIMARY KEY,
  sale_id uuid NOT NULL REFERENCES pos_sales(id) ON DELETE CASCADE,
  product_id uuid NOT NULL,
  name text NOT NULL,
  sku text NOT NULL DEFAULT '',
  image_url text NOT NULL DEFAULT '',
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 999),
  unit_price bigint NOT NULL CHECK (unit_price BETWEEN 0 AND 1000000000),
  list_price bigint NOT NULL CHECK (list_price >= 0),
  subtotal bigint NOT NULL CHECK (subtotal >= 0),
  inventory_deducted boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS pos_sale_items_sale_idx ON pos_sale_items(sale_id);

-- Migration 004: Third Normal Form (3NF)
-- Rule: No non-key column depends on another non-key column (no transitive dependencies).
-- Breaks 3NF in 2NF tables:
--   - customer_name, customer_email, customer_city depend on customer_id, not order_id
--   - category_name depends on category_id, not product_id
--   - unit_price on order_items is kept DELIBERATELY as a point-in-time copy so catalog price
--     updates never rewrite historical invoice totals.
-- Every table carries org_id in both its PRIMARY KEY and FOREIGN KEYs for strict tenant isolation.

CREATE TABLE IF NOT EXISTS public.categories (
  org_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS public.customers (
  org_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  city TEXT NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS public.products (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  name TEXT NOT NULL,
  catalog_price NUMERIC(10, 2) NOT NULL CHECK (catalog_price > 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES public.categories (org_id, category_id)
);

CREATE TABLE IF NOT EXISTS public.orders (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'cancelled')),
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES public.customers (org_id, customer_id)
);

CREATE TABLE IF NOT EXISTS public.order_items (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_no INTEGER NOT NULL CHECK (line_no > 0),
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price > 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id) REFERENCES public.orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, product_id)
);

CREATE INDEX IF NOT EXISTS idx_orders_org_date ON public.orders (org_id, order_date);
CREATE INDEX IF NOT EXISTS idx_order_items_org_prod ON public.order_items (org_id, product_id);

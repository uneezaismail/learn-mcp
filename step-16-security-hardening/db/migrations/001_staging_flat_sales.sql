-- Migration 001: Messy flat spreadsheet (staging.flat_sales)
-- Intentionally violates 1NF, 2NF, and 3NF to demonstrate real-world anomalies.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  row_id SERIAL PRIMARY KEY,
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  status TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  products_text TEXT NOT NULL,
  category_name TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  unit_price NUMERIC(10, 2) NOT NULL
);

TRUNCATE TABLE staging.flat_sales RESTART IDENTITY;

INSERT INTO staging.flat_sales (
  org_id, order_id, order_date, status,
  customer_name, customer_email, customer_city,
  products_text, category_name, quantity, unit_price
) VALUES
  ('org_demo_stockroom', 'ORD-1001', '2026-01-14', 'completed', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi', 'Basmati Rice 5kg', 'Grains & Staples', 20, 18.50),
  ('org_demo_stockroom', 'ORD-1001', '2026-01-14', 'completed', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi', 'Cooking Oil 5L', 'Oils & Ghee', 10, 24.00),
  ('org_demo_stockroom', 'ORD-1002', '2026-02-08', 'completed', 'Lahore Mart', 'sana@lahoremart.pk', 'Lahore', 'Whole Wheat Flour 10kg', 'Grains & Staples', 15, 12.00),
  -- Deliberate 1NF violation: multiple products packed into one cell
  ('org_demo_stockroom', 'ORD-1003', '2026-03-19', 'completed', 'Islamabad Traders', 'omar@isbtraders.pk', 'Islamabad', 'Basmati Rice 5kg, Green Tea 500g', 'Grains & Staples', 12, 18.50),
  ('org_demo_stockroom', 'ORD-1004', '2026-04-11', 'completed', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi', 'Red Lentils 2kg', 'Pulses & Lentils', 30, 6.50),
  ('org_demo_stockroom', 'ORD-1005', '2026-05-22', 'completed', 'Multan Grocers', 'bilal@multangrocers.pk', 'Multan', 'Cooking Oil 5L', 'Oils & Ghee', 18, 24.00),
  ('org_demo_stockroom', 'ORD-1006', '2026-06-15', 'completed', 'Lahore Mart', 'sana@lahoremart.pk', 'Lahore', 'Spice Mix Pack', 'Spices', 25, 4.50),
  -- Deliberate Update Anomaly: Karachi Foods recorded with wrong city 'Lahore'
  ('org_demo_stockroom', 'ORD-1007', '2026-07-09', 'completed', 'Karachi Foods', 'ali@karachifoods.pk', 'Lahore', 'Basmati Rice 5kg', 'Grains & Staples', 25, 19.00),
  ('org_demo_stockroom', 'ORD-1008', '2026-08-21', 'completed', 'Peshawar Cash & Carry', 'zain@peshawarcc.pk', 'Peshawar', 'Green Tea 500g', 'Beverages', 40, 7.25),
  ('org_demo_stockroom', 'ORD-1009', '2026-09-12', 'completed', 'Islamabad Traders', 'omar@isbtraders.pk', 'Islamabad', 'Cooking Oil 5L', 'Oils & Ghee', 14, 25.00),
  -- Only order containing Frozen Paratha 10pk (Delete Anomaly demonstration)
  ('org_demo_stockroom', 'ORD-1010', '2026-10-03', 'completed', 'Multan Grocers', 'bilal@multangrocers.pk', 'Multan', 'Frozen Paratha 10pk', 'Frozen Foods', 22, 8.00),
  ('org_demo_stockroom', 'ORD-1011', '2026-11-05', 'completed', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi', 'Basmati Rice 5kg', 'Grains & Staples', 30, 21.00),
  ('org_demo_stockroom', 'ORD-1012', '2026-11-18', 'pending', 'Lahore Mart', 'sana@lahoremart.pk', 'Lahore', 'Red Lentils 2kg, Spice Mix Pack', 'Pulses & Lentils', 15, 6.50);

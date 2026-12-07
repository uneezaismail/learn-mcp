-- Migration 005: Seed normalized 3NF sales data for demo company (org_demo_stockroom)
-- Note: Basmati Rice 5kg has catalog_price 21.00, while older orders preserve their 18.50 / 19.00 unit_price.

INSERT INTO public.categories (org_id, category_id, name) VALUES
  ('org_demo_stockroom', 'cat_grains', 'Grains & Staples'),
  ('org_demo_stockroom', 'cat_oils', 'Oils & Ghee'),
  ('org_demo_stockroom', 'cat_pulses', 'Pulses & Lentils'),
  ('org_demo_stockroom', 'cat_spices', 'Spices'),
  ('org_demo_stockroom', 'cat_beverages', 'Beverages'),
  ('org_demo_stockroom', 'cat_frozen', 'Frozen Foods')
ON CONFLICT (org_id, category_id) DO NOTHING;

INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES
  ('org_demo_stockroom', 'cust_kf', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi'),
  ('org_demo_stockroom', 'cust_lm', 'Lahore Mart', 'sana@lahoremart.pk', 'Lahore'),
  ('org_demo_stockroom', 'cust_it', 'Islamabad Traders', 'omar@isbtraders.pk', 'Islamabad'),
  ('org_demo_stockroom', 'cust_mg', 'Multan Grocers', 'bilal@multangrocers.pk', 'Multan'),
  ('org_demo_stockroom', 'cust_pc', 'Peshawar Cash & Carry', 'zain@peshawarcc.pk', 'Peshawar')
ON CONFLICT (org_id, customer_id) DO NOTHING;

INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price) VALUES
  ('org_demo_stockroom', 'prod_rice', 'cat_grains', 'Basmati Rice 5kg', 21.00),
  ('org_demo_stockroom', 'prod_oil', 'cat_oils', 'Cooking Oil 5L', 25.00),
  ('org_demo_stockroom', 'prod_flour', 'cat_grains', 'Whole Wheat Flour 10kg', 12.00),
  ('org_demo_stockroom', 'prod_tea', 'cat_beverages', 'Green Tea 500g', 7.25),
  ('org_demo_stockroom', 'prod_lentils', 'cat_pulses', 'Red Lentils 2kg', 6.50),
  ('org_demo_stockroom', 'prod_spice', 'cat_spices', 'Spice Mix Pack', 4.50),
  ('org_demo_stockroom', 'prod_paratha', 'cat_frozen', 'Frozen Paratha 10pk', 8.00)
ON CONFLICT (org_id, product_id) DO NOTHING;

INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES
  ('org_demo_stockroom', 'ORD-1001', 'cust_kf', '2026-01-14', 'completed'),
  ('org_demo_stockroom', 'ORD-1002', 'cust_lm', '2026-02-08', 'completed'),
  ('org_demo_stockroom', 'ORD-1003', 'cust_it', '2026-03-19', 'completed'),
  ('org_demo_stockroom', 'ORD-1004', 'cust_kf', '2026-04-11', 'completed'),
  ('org_demo_stockroom', 'ORD-1005', 'cust_mg', '2026-05-22', 'completed'),
  ('org_demo_stockroom', 'ORD-1006', 'cust_lm', '2026-06-15', 'completed'),
  ('org_demo_stockroom', 'ORD-1007', 'cust_kf', '2026-07-09', 'completed'),
  ('org_demo_stockroom', 'ORD-1008', 'cust_pc', '2026-08-21', 'completed'),
  ('org_demo_stockroom', 'ORD-1009', 'cust_it', '2026-09-12', 'completed'),
  ('org_demo_stockroom', 'ORD-1010', 'cust_mg', '2026-10-03', 'completed'),
  ('org_demo_stockroom', 'ORD-1011', 'cust_kf', '2026-11-05', 'completed'),
  ('org_demo_stockroom', 'ORD-1012', 'cust_lm', '2026-11-18', 'pending')
ON CONFLICT (org_id, order_id) DO NOTHING;

INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES
  ('org_demo_stockroom', 'ORD-1001', 1, 'prod_rice', 20, 18.50),
  ('org_demo_stockroom', 'ORD-1001', 2, 'prod_oil', 10, 24.00),
  ('org_demo_stockroom', 'ORD-1002', 1, 'prod_flour', 15, 12.00),
  ('org_demo_stockroom', 'ORD-1003', 1, 'prod_rice', 12, 18.50),
  ('org_demo_stockroom', 'ORD-1003', 2, 'prod_tea', 8, 7.00),
  ('org_demo_stockroom', 'ORD-1004', 1, 'prod_lentils', 30, 6.50),
  ('org_demo_stockroom', 'ORD-1005', 1, 'prod_oil', 18, 24.00),
  ('org_demo_stockroom', 'ORD-1006', 1, 'prod_spice', 25, 4.50),
  ('org_demo_stockroom', 'ORD-1007', 1, 'prod_rice', 25, 19.00),
  ('org_demo_stockroom', 'ORD-1008', 1, 'prod_tea', 40, 7.25),
  ('org_demo_stockroom', 'ORD-1009', 1, 'prod_oil', 14, 25.00),
  ('org_demo_stockroom', 'ORD-1010', 1, 'prod_paratha', 22, 8.00),
  ('org_demo_stockroom', 'ORD-1011', 1, 'prod_rice', 30, 21.00),
  ('org_demo_stockroom', 'ORD-1012', 1, 'prod_lentils', 15, 6.50),
  ('org_demo_stockroom', 'ORD-1012', 2, 'prod_spice', 10, 4.50)
ON CONFLICT (org_id, order_id, line_no) DO NOTHING;

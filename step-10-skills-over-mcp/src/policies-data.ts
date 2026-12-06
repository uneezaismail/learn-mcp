export interface SeedPolicyDoc {
  documentId: string;
  title: string;
  rules: string[];
}

export const STANDARD_COMPANY_POLICIES: SeedPolicyDoc[] = [
  {
    documentId: "discount_policy.md",
    title: "Sales Discount Policy",
    rules: [
      "New customers may receive up to a 15% introductory discount on their first order with sales manager approval.",
      "Bulk wholesale orders exceeding 50 units qualify for an automatic 8% volume rebate.",
      "Clearance and seasonal promotional items are capped at a 5% extra markdown.",
    ],
  },
  {
    documentId: "returns_policy.md",
    title: "Returns and Refunds Policy",
    rules: [
      "Unopened dry goods in original packaging may be returned within 30 days of delivery for a full refund.",
      "Opened items or broken seals cannot be returned or refunded unless the product arrived damaged or spoiled.",
      "Claims for damaged cold storage shipments must be filed within 48 hours with photo evidence.",
    ],
  },
  {
    documentId: "credit_terms.md",
    title: "Distributor Credit & Payment Terms",
    rules: [
      "Approved distributor accounts receive Net-30 payment terms up to a PKR 500,000 credit limit.",
      "Overdue invoices past 45 days automatically pause new credit orders until settled.",
    ],
  },
];

export const STRICT_COMPANY_POLICIES: SeedPolicyDoc[] = [
  {
    documentId: "discount_policy.md",
    title: "Strict Sales Discount Policy",
    rules: [
      "New customers may receive at most a 10% introductory discount on their first order; anything above 10% is prohibited.",
      "Bulk orders exceeding 100 units qualify for a 5% volume rebate.",
    ],
  },
  {
    documentId: "returns_policy.md",
    title: "Strict Returns Policy",
    rules: [
      "Unopened items may be returned within 14 days of delivery with prior RMA authorization.",
      "Opened items are final sale and strictly ineligible for refunds unless defective upon arrival.",
    ],
  },
  {
    documentId: "credit_terms.md",
    title: "Strict Credit Terms",
    rules: [
      "New accounts require cash on delivery (COD) for the first three orders before Net-15 invoice terms apply.",
    ],
  },
];

export interface SeedProductDescription {
  productId: string;
  categoryId: string;
  name: string;
  catalogPrice: number;
  description: string;
}

export const PRODUCT_CATALOG_SEED: SeedProductDescription[] = [
  {
    productId: "prod_rice",
    categoryId: "cat_grains",
    name: "Basmati Rice 5kg",
    catalogPrice: 21.0,
    description: "Long-grain aromatic Pakistani Basmati rice in a 5kg woven wholesale sack for retail grocery and biryani catering.",
  },
  {
    productId: "prod_oil",
    categoryId: "cat_oils",
    name: "Cooking Oil 5L",
    catalogPrice: 25.0,
    description: "Refined cholesterol-free vegetable cooking oil in a 5-liter food-grade jerrycan for frying and commercial kitchens.",
  },
  {
    productId: "prod_flour",
    categoryId: "cat_grains",
    name: "Whole Wheat Flour 10kg",
    catalogPrice: 12.0,
    description: "Stone-milled whole wheat chakki atta flour 10kg bag ideal for bakeries, flatbreads, and daily household baking.",
  },
  {
    productId: "prod_tea",
    categoryId: "cat_beverages",
    name: "Green Tea 500g",
    catalogPrice: 7.25,
    description: "Loose-leaf highland green tea 500g foil-sealed pack rich in antioxidants for cafes and beverage distributors.",
  },
  {
    productId: "prod_lentils",
    categoryId: "cat_pulses",
    name: "Red Lentils 2kg",
    catalogPrice: 6.5,
    description: "Cleaned and sorted split red masoor lentils 2kg pouch high in plant protein for dry-goods retailers.",
  },
  {
    productId: "prod_spice",
    categoryId: "cat_spices",
    name: "Spice Mix Pack",
    catalogPrice: 4.5,
    description: "Assorted traditional spice blend sachets including cumin, coriander, turmeric, and garam masala seasoning.",
  },
  {
    productId: "prod_paratha",
    categoryId: "cat_frozen",
    name: "Frozen Paratha 10pk",
    catalogPrice: 8.0,
    description: "Ready-to-cook flaky frozen wheat parathas 10-pack requiring deep-freezer cold storage until preparation.",
  },
  {
    productId: "prod_coldbox",
    categoryId: "cat_frozen",
    name: "Insulated Cold-Chain Box 20L",
    catalogPrice: 85.0,
    description: "Insulated medical and cold-storage cooler box designed for keeping vaccines, biologics, and temperature-sensitive chilled goods between 2C and 8C during transport.",
  },
];

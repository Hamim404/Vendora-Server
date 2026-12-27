import "dotenv/config";
import { MongoClient } from "mongodb";

const uri = process.env.MONGODB_URI;
if (!uri) {
  console.error("Missing MONGODB_URI in vendora-server/.env");
  process.exit(1);
}

const categories = [
  {
    id: "cat-1",
    name: "Electronics & Gadgets",
    slug: "electronics",
    subCategories: ["Headphones", "Keyboards", "Smartwatches", "Accessories"],
  },
  {
    id: "cat-2",
    name: "Men's Fashion",
    slug: "mens-fashion",
    subCategories: ["Panjabi", "Casual Shirts", "Sneakers", "Watches"],
  },
  {
    id: "cat-3",
    name: "Women's Fashion",
    slug: "womens-fashion",
    subCategories: ["Jamdani Saree", "Kurtis", "Handbags", "Jewelry"],
  },
  {
    id: "cat-4",
    name: "Home & Living",
    slug: "home-living",
    subCategories: ["Decor", "Lighting", "Kitchen", "Bedding"],
  },
  {
    id: "cat-5",
    name: "Organic & Groceries",
    slug: "organic-groceries",
    subCategories: ["Honey", "Spices", "Tea", "Cold-Pressed Oils"],
  },
];

const vendors = [
  {
    id: "v-1",
    ownerUserId: null, // Linked to demo vendor account in Phase B2
    name: "Dhaka Tech Hub",
    slug: "dhaka-tech-hub",
    status: "approved",
    commissionRate: 10,
    rating: 4.8,
    location: "Elephant Road, Dhaka",
    contactEmail: "vendor@vendora.bd",
    contactPhone: "01812000002",
    description:
      "Authorized gadgets, mechanical keyboards, and audio gear with official warranty.",
    banner: "https://unsplash.com",
    logo: "https://unsplash.com",
    joinedAt: "2025-11-10",
  },
  {
    id: "v-2",
    ownerUserId: null,
    name: "Narsingdi Loom & Craft",
    slug: "narsingdi-loom-craft",
    status: "approved",
    commissionRate: 8,
    rating: 4.9,
    location: "Narsingdi Sadar, Dhaka Division",
    contactEmail: "craft@vendora.bd",
    contactPhone: "01713000003",
    description:
      "Authentic handloom Jamdani sarees, cotton panjabis, and heritage woven textiles.",
    banner: "https://unsplash.com",
    logo: "https://unsplash.com",
    joinedAt: "2025-12-01",
  },
];

const products = [
  {
    id: "prod-1",
    name: "ANC Studio Wireless Headphones",
    slug: "anc-studio-wireless-headphones",
    category: "Electronics & Gadgets",
    categorySlug: "electronics",
    price: 89,
    oldPrice: 115,
    stock: 18,
    soldCount: 64,
    rating: 4.8,
    reviewsCount: 0,
    status: "published",
    vendorId: "v-1",
    vendor: { id: "v-1", name: "Dhaka Tech Hub", slug: "dhaka-tech-hub" },
    image: "https://unsplash.com",
    images: ["https://unsplash.com", "https://unsplash.com"],
    description:
      "Hybrid active noise-cancelling over-ear headphones with 40-hour battery life and low-latency Bluetooth 5.3.",
    specifications: [
      { label: "Battery Life", value: "40 Hours" },
      { label: "Connectivity", value: "Bluetooth 5.3 + USB-C" },
      { label: "Warranty", value: "1 Year Official" },
    ],
    createdAt: "2026-01-10T10:00:00.000Z",
  },
  {
    id: "prod-2",
    name: "RGB 75% Hot-Swappable Mechanical Keyboard",
    slug: "rgb-75-mechanical-keyboard",
    category: "Electronics & Gadgets",
    categorySlug: "electronics",
    price: 65,
    oldPrice: 79,
    stock: 12,
    soldCount: 41,
    rating: 4.9,
    reviewsCount: 0,
    status: "published",
    vendorId: "v-1",
    vendor: { id: "v-1", name: "Dhaka Tech Hub", slug: "dhaka-tech-hub" },
    image: "https://unsplash.com",
    images: ["https://unsplash.com"],
    description:
      "Gasket-mounted 75% compact mechanical keyboard with tactile switches, PBT keycaps, and tri-mode wireless.",
    specifications: [
      { label: "Layout", value: "75% (82 Keys)" },
      { label: "Switches", value: "Hot-Swappable Tactile" },
    ],
    createdAt: "2026-01-12T10:00:00.000Z",
  },
  {
    id: "prod-3",
    name: "Handwoven Dhakai Jamdani Saree (Emerald)",
    slug: "handwoven-dhakai-jamdani-saree",
    category: "Women's Fashion",
    categorySlug: "womens-fashion",
    price: 75,
    oldPrice: 95,
    stock: 9,
    soldCount: 53,
    rating: 5.0,
    reviewsCount: 0,
    status: "published",
    vendorId: "v-2",
    vendor: {
      id: "v-2",
      name: "Narsingdi Loom & Craft",
      slug: "narsingdi-loom-craft",
    },
    image: "https://unsplash.com",
    images: ["https://unsplash.com"],
    description:
      "Pure cotton-silk blend Jamdani woven by master artisans in Narsingdi with intricate floral motifs.",
    specifications: [
      { label: "Material", value: "80-Count Cotton-Silk" },
      { label: "Origin", value: "Narsingdi, Bangladesh" },
    ],
    createdAt: "2026-01-14T10:00:00.000Z",
  },
  {
    id: "prod-4",
    name: "Premium Embroidered Cotton Panjabi",
    slug: "premium-embroidered-cotton-panjabi",
    category: "Men's Fashion",
    categorySlug: "mens-fashion",
    price: 38,
    oldPrice: 45,
    stock: 25,
    soldCount: 72,
    rating: 4.7,
    reviewsCount: 0,
    status: "published",
    vendorId: "v-2",
    vendor: {
      id: "v-2",
      name: "Narsingdi Loom & Craft",
      slug: "narsingdi-loom-craft",
    },
    image: "https://unsplash.com",
    images: ["https://unsplash.com"],
    description:
      "Breathable handloom cotton panjabi tailored for festive occasions and everyday comfort.",
    specifications: [
      { label: "Fabric", value: "100% Handloom Cotton" },
      { label: "Fit", value: "Regular Tailored" },
    ],
    createdAt: "2026-01-16T10:00:00.000Z",
  },
];

const coupons = [
  {
    id: "cpn-1",
    code: "WELCOME10",
    description: "10% off on orders over $30 (up to $15 off)",
    type: "percentage",
    value: 10,
    minOrderAmount: 30,
    maxDiscount: 15,
    usageLimit: 500,
    usedCount: 14,
    expiresAt: "2027-12-31",
    isActive: true,
  },
  {
    id: "cpn-2",
    code: "FLAT5",
    description: "Flat $5 off on orders above $25",
    type: "fixed",
    value: 5,
    minOrderAmount: 25,
    maxDiscount: 5,
    usageLimit: 300,
    usedCount: 9,
    expiresAt: "2027-12-31",
    isActive: true,
  },
];

const settings = {
  id: "global",
  siteName: "Vendora",
  supportEmail: "support@vendora.bd",
  supportPhone: "+880 1700-000000",
  INSIDE_DHAKA: 2,
  OUTSIDE_DHAKA: 5,
  FREE_DELIVERY_THRESHOLD: 50,
};

async function runSeed() {
  const client = new MongoClient(uri);
  try {
    await client.connect();
    const db = client.db("vendora");

    await Promise.all([
      db.collection("categories").deleteMany({}),
      db.collection("vendors").deleteMany({}),
      db.collection("products").deleteMany({}),
      db.collection("coupons").deleteMany({}),
      db.collection("settings").deleteMany({}),
    ]);

    await db.collection("categories").insertMany(categories);
    await db.collection("vendors").insertMany(vendors);
    await db.collection("products").insertMany(products);
    await db.collection("coupons").insertMany(coupons);
    await db.collection("settings").insertOne(settings);

    console.log("Seeded MongoDB Atlas (vendora) successfully!");
  } finally {
    await client.close();
  }
}

runSeed();

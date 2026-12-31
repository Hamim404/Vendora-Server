import "dotenv/config";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { Resend } from "resend";
import { v2 as cloudinary } from "cloudinary";
import express from "express";
import cors from "cors";
import { MongoClient, ServerApiVersion } from "mongodb";

const app = express();
app.set("trust proxy", 1);
const PORT = process.env.PORT || 5000;
const NEXT_APP_URL = process.env.NEXT_APP_URL || "http://localhost:3000";
const INTERNAL_API_SECRET = process.env.INTERNAL_API_SECRET || "";
const MONGODB_URI = process.env.MONGODB_URI;

if (!MONGODB_URI) {
  console.error("Missing MONGODB_URI in vendora-server/.env");
  process.exit(1);
}

app.use(cors({ origin: NEXT_APP_URL, credentials: true }));
app.use(express.json({ limit: "8mb" }));
app.use(helmet());

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 250,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many requests. Please try again shortly." },
});

const checkoutLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 15,
  message: {
    success: false,
    message: "Too many order attempts. Please wait a few minutes.",
  },
});

app.use("/api", apiLimiter);
// ---------------------------------------------------------------------------
// 1. Official MongoDB Node.js Driver Setup
// ---------------------------------------------------------------------------
const client = new MongoClient(MONGODB_URI, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

let db;
const resend = process.env.RESEND_API_KEY
  ? new Resend(process.env.RESEND_API_KEY)
  : null;

if (process.env.CLOUDINARY_CLOUD_NAME) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
  });
}

async function createNotificationAndEmail(
  database,
  { userId, email, title, message },
) {
  if (userId) {
    await database.collection("notifications").insertOne({
      id: `notif-${Date.now()}-${Math.floor(Math.random() * 100)}`,
      userId,
      title,
      message,
      read: false,
      createdAt: new Date().toISOString(),
    });
  }
  if (resend && email) {
    await resend.emails
      .send({
        from: process.env.EMAIL_FROM || "Vendora <onboarding@resend.dev>",
        to: email,
        subject: title,
        html: `<div style="font-family:sans-serif;padding:16px"><h2>${title}</h2><p>${message}</p></div>`,
      })
      .catch(() => {});
  }
}
// ---------------------------------------------------------------------------
// 7. Phase B6: Cloud Image Upload (FR-32), Dynamic Policies, Notifications,
//    Vendor Product Archive & Payouts, and Advanced Admin Tools
// ---------------------------------------------------------------------------

// Cloud Image Upload (Cloudinary + 5MB/MIME enforcement per FR-32)
app.post("/api/upload", requireAuth, async (req, res) => {
  try {
    const { dataUrl, fileName = "product" } = req.body;
    if (!dataUrl || typeof dataUrl !== "string") {
      return res
        .status(400)
        .json({ success: false, message: "No image data provided." });
    }

    const mimeMatch = dataUrl.match(/^data:(image\/(jpeg|png|webp));base64,/);
    if (!mimeMatch) {
      return res.status(400).json({
        success: false,
        message: "Only JPG, PNG, and WebP formats are supported.",
      });
    }

    const approxBytes = Math.ceil((dataUrl.length * 3) / 4);
    if (approxBytes > 5 * 1024 * 1024) {
      return res
        .status(400)
        .json({ success: false, message: "Image exceeds 5 MB limit." });
    }

    if (process.env.CLOUDINARY_CLOUD_NAME) {
      const uploaded = await cloudinary.uploader.upload(dataUrl, {
        folder: "vendora-products",
        public_id: `${slugify(fileName)}-${Date.now()}`,
      });
      return res.json({ success: true, url: uploaded.secure_url });
    }

    // Fallback when Cloudinary keys aren't set yet
    return res.json({ success: true, url: dataUrl });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Public Policies & Tax Config Reader
app.get("/api/policies/:slug", async (req, res) => {
  const database = await connectToMongoDB();
  const settings =
    (await database.collection("settings").findOne({ id: "global" })) || {};
  const policies = settings.policies || {};
  res.json({
    slug: req.params.slug,
    content: policies[req.params.slug] || "",
    taxRate: settings.taxRate || 0,
  });
});

// Mark Notifications Read
app.patch(
  "/api/account/notifications/read-all",
  requireAuth,
  async (req, res) => {
    const database = await connectToMongoDB();
    await database
      .collection("notifications")
      .updateMany({ userId: req.user.id }, { $set: { read: true } });
    res.json({ success: true });
  },
);

// Vendor: Archive / Restore Product (Soft Delete)
app.patch(
  "/api/vendor/products/:productId/archive",
  requireAuth,
  requireRole("vendor"),
  async (req, res) => {
    const database = await connectToMongoDB();
    const prod = await database
      .collection("products")
      .findOne({ id: req.params.productId, vendorId: req.user.vendorId });
    if (!prod)
      return res
        .status(404)
        .json({ success: false, message: "Product not found." });

    const nextStatus = prod.status === "archived" ? "published" : "archived";
    await database
      .collection("products")
      .updateOne({ id: prod.id }, { $set: { status: nextStatus } });
    res.json({ success: true, status: nextStatus });
  },
);

// Vendor: Request Payout & View Payout History
app.get(
  "/api/vendor/payouts",
  requireAuth,
  requireRole("vendor"),
  async (req, res) => {
    const database = await connectToMongoDB();
    const payouts = await database
      .collection("payouts")
      .find({ vendorId: req.user.vendorId })
      .sort({ createdAt: -1 })
      .toArray();
    res.json(payouts);
  },
);

app.post(
  "/api/vendor/payouts",
  requireAuth,
  requireRole("vendor"),
  async (req, res) => {
    const database = await connectToMongoDB();
    const amount = Number(req.body.amount);
    if (!amount || amount <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "Enter a valid payout amount." });
    }

    const payout = {
      id: `pay-${Date.now()}`,
      vendorId: req.user.vendorId,
      amount,
      method: req.body.method || "Stripe Connect / Bank Transfer",
      status: "Completed",
      createdAt: new Date().toISOString(),
    };

    await database.collection("payouts").insertOne(payout);
    await createNotificationAndEmail(database, {
      userId: req.user.id,
      email: req.user.email,
      title: "Payout Processed",
      message: `Your payout request of $${amount.toFixed(2)} via ${payout.method} has been recorded.`,
    });

    res.json({ success: true, payout });
  },
);

// Admin: Edit Existing Category (Name + Subcategories)
app.patch(
  "/api/admin/categories/:categoryId",
  requireAuth,
  requireRole("admin"),
  async (req, res) => {
    const database = await connectToMongoDB();
    const { name, subCategoriesRaw } = req.body;
    const subCategories = String(subCategoriesRaw || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    await database.collection("categories").updateOne(
      { id: req.params.categoryId },
      {
        $set: {
          name: String(name || "").trim(),
          slug: slugify(name),
          subCategories: subCategories.length ? subCategories : ["General"],
        },
      },
    );
    await logAdminAudit(database, req.user.name, "Edited Category", name);
    res.json({ success: true });
  },
);

// Admin: Override Order Status + Notify Customer
app.patch(
  "/api/admin/orders/:orderId/status",
  requireAuth,
  requireRole("admin"),
  async (req, res) => {
    const database = await connectToMongoDB();
    const { nextStatus } = req.body;
    const order = await database
      .collection("orders")
      .findOne({ id: req.params.orderId });
    if (!order) return res.status(404).json({ success: false });

    const updatedItems = order.items.map((i) => ({
      ...i,
      subOrderStatus: nextStatus,
    }));
    await database.collection("orders").updateOne(
      { id: order.id },
      {
        $set: { status: nextStatus, items: updatedItems },
        $push: {
          timeline: {
            status: nextStatus,
            note: `Status updated to ${nextStatus} by Admin`,
            at: new Date().toISOString(),
          },
        },
      },
    );

    await createNotificationAndEmail(database, {
      userId: order.customerId,
      email: order.customerEmail,
      title: `Order ${order.id} Update: ${nextStatus}`,
      message: `Your Vendora order ${order.id} is now ${nextStatus}.`,
    });
    await logAdminAudit(
      database,
      req.user.name,
      `Admin Order Status -> ${nextStatus}`,
      order.id,
    );
    res.json({ success: true });
  },
);

// Admin: Multi-Dimension Reports (By Day, Month, Vendor, Category)
app.get(
  "/api/admin/reports/breakdown",
  requireAuth,
  requireRole("admin"),
  async (_req, res) => {
    const database = await connectToMongoDB();
    const [orders, products] = await Promise.all([
      database
        .collection("orders")
        .find({ status: { $nin: ["Cancelled", "Refunded"] } })
        .toArray(),
      database.collection("products").find({}).toArray(),
    ]);

    const prodCategoryMap = new Map(products.map((p) => [p.id, p.category]));
    const byDay = {};
    const byMonth = {};
    const byVendor = {};
    const byCategory = {};

    for (const o of orders) {
      const dayKey = o.createdAt.slice(0, 10);
      const monthKey = o.createdAt.slice(0, 7);
      byDay[dayKey] = (byDay[dayKey] || 0) + o.total;
      byMonth[monthKey] = (byMonth[monthKey] || 0) + o.total;

      for (const item of o.items) {
        const lineTotal = item.price * item.quantity;
        byVendor[item.vendorName] =
          (byVendor[item.vendorName] || 0) + lineTotal;
        const catName = prodCategoryMap.get(item.productId) || "Other";
        byCategory[catName] = (byCategory[catName] || 0) + lineTotal;
      }
    }

    const toList = (obj) =>
      Object.entries(obj)
        .map(([label, value]) => ({ label, value: Number(value.toFixed(2)) }))
        .sort((a, b) => b.value - a.value);

    res.json({
      byDay: toList(byDay),
      byMonth: toList(byMonth),
      byVendor: toList(byVendor),
      byCategory: toList(byCategory),
    });
  },
);

// Admin: Update Tax Rate & Storefront Policies
app.patch(
  "/api/admin/settings/policies",
  requireAuth,
  requireRole("admin"),
  async (req, res) => {
    const database = await connectToMongoDB();
    const { taxRate = 0, policies = {} } = req.body;
    await database.collection("settings").updateOne(
      { id: "global" },
      {
        $set: {
          taxRate: Math.max(0, Number(taxRate) || 0),
          policies,
        },
      },
      { upsert: true },
    );
    await logAdminAudit(
      database,
      req.user.name,
      "Updated Tax & Policies",
      `Tax: ${taxRate}%`,
    );
    res.json({ success: true });
  },
);

export async function connectToMongoDB() {
  if (db) return db;
  await client.connect();
  db = client.db("vendora");

  await Promise.all([
    db.collection("categories").createIndex({ slug: 1 }, { unique: true }),
    db.collection("vendors").createIndex({ id: 1 }, { unique: true }),
    db.collection("products").createIndex({ id: 1 }, { unique: true }),
    db.collection("products").createIndex({ categorySlug: 1, status: 1 }),
    db.collection("orders").createIndex({ id: 1 }, { unique: true }),
    db.collection("orders").createIndex({ customerId: 1, createdAt: -1 }),
    db.collection("coupons").createIndex({ code: 1 }, { unique: true }),
  ]);

  console.log("You successfully connected to MongoDB Atlas (vendora)!");
  return db;
}

export async function disconnectFromMongoDB() {
  await client.close();
}

// ---------------------------------------------------------------------------
// 2. Zero-Trust Session, Role & Internal Secret Middlewares
// ---------------------------------------------------------------------------
async function requireAuth(req, res, next) {
  try {
    const cookie = req.headers.cookie || "";
    if (!cookie) {
      return res.status(401).json({ message: "Authentication required." });
    }

    const response = await fetch(`${NEXT_APP_URL}/api/auth/get-session`, {
      headers: { cookie },
    });
    if (!response.ok) {
      return res.status(401).json({ message: "Invalid or expired session." });
    }

    const sessionData = await response.json();
    if (!sessionData?.user) {
      return res.status(401).json({ message: "Unauthorized." });
    }

    if (sessionData.user.status === "blocked") {
      return res
        .status(403)
        .json({ message: "Your account has been blocked." });
    }

    req.user = sessionData.user;
    next();
  } catch {
    res.status(401).json({ message: "Session verification failed." });
  }
}

function requireRole(...allowedRoles) {
  return (req, res, next) => {
    const userRoles = Array.isArray(req.user?.roles)
      ? req.user.roles
      : String(req.user?.roles || "customer").split(",");

    const hasMatch = allowedRoles.some((role) => userRoles.includes(role));
    if (!hasMatch) {
      return res.status(403).json({ message: "Insufficient permissions." });
    }
    next();
  };
}

function requireInternalSecret(req, res, next) {
  const incomingSecret = req.headers["x-internal-secret"];
  if (!INTERNAL_API_SECRET || incomingSecret !== INTERNAL_API_SECRET) {
    return res
      .status(403)
      .json({ message: "Forbidden: invalid internal secret." });
  }
  next();
}

function slugify(text) {
  return String(text || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

async function logAdminAudit(database, adminName, action, target) {
  await database.collection("auditLogs").insertOne({
    id: `log-${Date.now()}-${Math.floor(Math.random() * 100)}`,
    adminName,
    action,
    target,
    at: new Date().toISOString(),
  });
}

// ---------------------------------------------------------------------------
// 3. Public Storefront Routes
// ---------------------------------------------------------------------------
app.get("/api/health", async (_req, res) => {
  const database = await connectToMongoDB();
  const [categories, vendors, products] = await Promise.all([
    database.collection("categories").countDocuments(),
    database.collection("vendors").countDocuments(),
    database.collection("products").countDocuments(),
  ]);
  res.json({
    ok: true,
    service: "vendora-server",
    counts: { categories, vendors, products },
  });
});

app.get("/api/categories", async (_req, res) => {
  const database = await connectToMongoDB();
  const categories = await database.collection("categories").find({}).toArray();
  res.json(categories);
});

app.get("/api/coupons/active", async (_req, res) => {
  const database = await connectToMongoDB();
  const coupons = await database
    .collection("coupons")
    .find({ isActive: true })
    .toArray();
  res.json(coupons);
});

app.post("/api/coupons/validate", async (req, res) => {
  const database = await connectToMongoDB();
  const { code, subtotal = 0 } = req.body;
  const coupon = await database.collection("coupons").findOne({
    code: String(code || "")
      .trim()
      .toUpperCase(),
  });

  if (!coupon || !coupon.isActive) {
    return res.json({
      valid: false,
      message: "Invalid or inactive coupon code.",
    });
  }
  if (coupon.expiresAt && new Date(coupon.expiresAt) < new Date()) {
    return res.json({ valid: false, message: "This coupon has expired." });
  }
  if (coupon.usageLimit && coupon.usedCount >= coupon.usageLimit) {
    return res.json({ valid: false, message: "Coupon usage limit reached." });
  }
  if (Number(subtotal) < (coupon.minOrderAmount || 0)) {
    return res.json({
      valid: false,
      message: `Minimum order of $${coupon.minOrderAmount} required for this code.`,
    });
  }

  res.json({ valid: true, coupon });
});

app.get("/api/vendors", async (_req, res) => {
  const database = await connectToMongoDB();
  const vendors = await database
    .collection("vendors")
    .find({ status: "approved" })
    .toArray();
  res.json(vendors);
});

app.get("/api/vendors/:vendorId", async (req, res) => {
  const database = await connectToMongoDB();
  const vendor = await database
    .collection("vendors")
    .findOne({ id: req.params.vendorId, status: "approved" });
  if (!vendor) return res.status(404).json({ message: "Vendor not found" });
  res.json(vendor);
});

app.get("/api/products", async (req, res) => {
  const database = await connectToMongoDB();
  const {
    q = "",
    category = "",
    minPrice = 0,
    maxPrice = 0,
    minRating = 0,
    inStockOnly = "0",
    sort = "newest",
    page = 1,
    vendorId = "",
  } = req.query;

  const approvedVendors = await database
    .collection("vendors")
    .find({ status: "approved" }, { projection: { id: 1 } })
    .toArray();
  const approvedVendorIds = approvedVendors.map((v) => v.id);

  const filter = {
    status: "published",
    vendorId: vendorId
      ? approvedVendorIds.includes(vendorId)
        ? vendorId
        : "__none__"
      : { $in: approvedVendorIds },
  };

  if (q.trim()) {
    const regex = new RegExp(
      q.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      "i",
    );
    filter.$or = [
      { name: regex },
      { category: regex },
      { "vendor.name": regex },
    ];
  }
  if (category) filter.categorySlug = category;
  if (Number(minPrice) > 0 || Number(maxPrice) > 0) {
    filter.price = {};
    if (Number(minPrice) > 0) filter.price.$gte = Number(minPrice);
    if (Number(maxPrice) > 0) filter.price.$lte = Number(maxPrice);
  }
  if (Number(minRating) > 0) filter.rating = { $gte: Number(minRating) };
  if (inStockOnly === "1" || inStockOnly === "true") filter.stock = { $gt: 0 };

  const sortMap = {
    "price-asc": { price: 1 },
    "price-desc": { price: -1 },
    popular: { soldCount: -1 },
    newest: { createdAt: -1 },
  };

  const limit = 12;
  const currentPage = Math.max(1, Number(page) || 1);
  const totalItems = await database
    .collection("products")
    .countDocuments(filter);
  const totalPages = Math.max(1, Math.ceil(totalItems / limit));
  const safePage = Math.min(currentPage, totalPages);

  const items = await database
    .collection("products")
    .find(filter)
    .sort(sortMap[sort] || sortMap.newest)
    .skip((safePage - 1) * limit)
    .limit(limit)
    .toArray();

  res.json({ items, totalItems, totalPages, currentPage: safePage });
});

app.get("/api/products/:productId", async (req, res) => {
  const database = await connectToMongoDB();
  const product = await database
    .collection("products")
    .findOne({ id: req.params.productId, status: "published" });
  if (!product) return res.status(404).json({ message: "Product not found" });

  const [reviews, related] = await Promise.all([
    database
      .collection("reviews")
      .find({ productId: product.id })
      .sort({ createdAt: -1 })
      .toArray(),
    database
      .collection("products")
      .find({
        id: { $ne: product.id },
        status: "published",
        categorySlug: product.categorySlug,
      })
      .limit(4)
      .toArray(),
  ]);

  res.json({ product, reviews, related });
});
// ---------------------------------------------------------------------------
// 4. Customer Account & Order Routes (Authenticated via Cookie -> req.user)
// ---------------------------------------------------------------------------
app.get("/api/account/snapshot", requireAuth, async (req, res) => {
  const database = await connectToMongoDB();
  const userId = req.user.id;
  const wishlistIds = Array.isArray(req.query.wishlist)
    ? req.query.wishlist
    : req.query.wishlist
      ? String(req.query.wishlist).split(",")
      : [];

  const [
    orders,
    addresses,
    notifications,
    wishlistProducts,
    vendorApplication,
  ] = await Promise.all([
    database
      .collection("orders")
      .find({ customerId: userId })
      .sort({ createdAt: -1 })
      .toArray(),
    database.collection("addresses").find({ userId }).toArray(),
    database
      .collection("notifications")
      .find({ userId })
      .sort({ createdAt: -1 })
      .toArray(),
    wishlistIds.length > 0
      ? database
          .collection("products")
          .find({ id: { $in: wishlistIds }, status: "published" })
          .toArray()
      : [],
    database.collection("vendorApplications").findOne({ userId }),
  ]);

  res.json({
    orders,
    addresses,
    notifications,
    wishlistProducts,
    vendorApplication,
  });
});

app.post("/api/account/addresses", requireAuth, async (req, res) => {
  const database = await connectToMongoDB();
  const userId = req.user.id;
  const body = req.body;

  if (body.isDefault) {
    await database
      .collection("addresses")
      .updateMany({ userId }, { $set: { isDefault: false } });
  }

  const newAddress = {
    id: `addr-${Date.now()}`,
    userId,
    label: body.label || "Home",
    fullName: String(body.fullName || "").trim(),
    phone: String(body.phone || "").trim(),
    street: String(body.street || "").trim(),
    city: String(body.city || "").trim(),
    deliveryZone: body.deliveryZone || "INSIDE_DHAKA",
    isDefault: Boolean(body.isDefault),
  };

  await database.collection("addresses").insertOne(newAddress);
  res.json({ success: true, address: newAddress });
});

app.delete(
  "/api/account/addresses/:addressId",
  requireAuth,
  async (req, res) => {
    const database = await connectToMongoDB();
    await database
      .collection("addresses")
      .deleteOne({ id: req.params.addressId, userId: req.user.id });
    res.json({ success: true });
  },
);

app.post("/api/account/become-seller", requireAuth, async (req, res) => {
  const database = await connectToMongoDB();
  const userId = req.user.id;
  const existing = await database
    .collection("vendorApplications")
    .findOne({ userId, status: "Pending" });
  if (existing) {
    return res.status(400).json({
      success: false,
      message: "You already have a pending application.",
    });
  }

  const application = {
    id: `app-${Date.now()}`,
    userId,
    applicantName: req.user.name,
    applicantEmail: req.user.email,
    shopName: String(req.body.shopName || "").trim(),
    shopSlug: slugify(req.body.shopName),
    location: String(req.body.location || "").trim(),
    contactPhone: String(req.body.contactPhone || "").trim(),
    description: String(req.body.description || "").trim(),
    status: "Pending",
    createdAt: new Date().toISOString(),
  };

  await database.collection("vendorApplications").insertOne(application);
  res.json({ success: true });
});

// Place Order with Conditional Atomic Stock Decrement (FR-14 & FR-24)
app.post("/api/orders", requireAuth, checkoutLimiter, async (req, res) => {
  const database = await connectToMongoDB();

  const customer = req.user;
  if (!customer.emailVerified) {
    return res.status(403).json({
      success: false,
      message: "Please verify your email address before placing an order.",
    });
  }

  const {
    cartItems = [],
    shippingAddress,
    couponCode,
    paymentMethod,
  } = req.body;

  if (!cartItems.length) {
    return res
      .status(400)
      .json({ success: false, message: "Your cart is empty." });
  }

  const settings = (await database
    .collection("settings")
    .findOne({ id: "global" })) || {
    INSIDE_DHAKA: 2,
    OUTSIDE_DHAKA: 5,
    FREE_DELIVERY_THRESHOLD: 50,
    taxRate: 0,
  };

  const verifiedItems = [];
  const decremented = [];

  try {
    for (const item of cartItems) {
      const qty = Math.max(1, Number(item.quantity) || 1);
      // Conditional atomic update: only decrements if status === "published" AND stock >= qty (FR-24)
      const updatedProd = await database
        .collection("products")
        .findOneAndUpdate(
          { id: item.id, status: "published", stock: { $gte: qty } },
          { $inc: { stock: -qty, soldCount: qty } },
          { returnDocument: "after" },
        );

      if (!updatedProd) {
        // Roll back any earlier items in this cart
        for (const prev of decremented) {
          await database
            .collection("products")
            .updateOne(
              { id: prev.productId },
              { $inc: { stock: prev.quantity, soldCount: -prev.quantity } },
            );
        }
        return res.status(400).json({
          success: false,
          message: `"${item.name}" is out of stock or has insufficient quantity.`,
        });
      }

      decremented.push({ productId: updatedProd.id, quantity: qty });
      verifiedItems.push({
        productId: updatedProd.id,
        name: updatedProd.name,
        price: updatedProd.price,
        quantity: qty,
        image: updatedProd.image,
        vendorId: updatedProd.vendorId,
        vendorName: updatedProd.vendor.name,
        subOrderStatus: paymentMethod === "COD" ? "Confirmed" : "Pending",
      });
    }

    const subtotal = verifiedItems.reduce(
      (s, i) => s + i.price * i.quantity,
      0,
    );
    let discount = 0;
    let appliedCoupon = null;

    if (couponCode) {
      const cpn = await database.collection("coupons").findOne({
        code: String(couponCode).trim().toUpperCase(),
        isActive: true,
      });
      if (cpn && subtotal >= (cpn.minOrderAmount || 0)) {
        appliedCoupon = cpn;
        discount =
          cpn.type === "percentage"
            ? Math.min(
                (subtotal * cpn.value) / 100,
                cpn.maxDiscount || Infinity,
              )
            : cpn.value;
        discount = Number(Math.min(discount, subtotal).toFixed(2));
        await database
          .collection("coupons")
          .updateOne({ id: cpn.id }, { $inc: { usedCount: 1 } });
      }
    }

    const discountedSubtotal = subtotal - discount;
    const deliveryFee =
      discountedSubtotal >= settings.FREE_DELIVERY_THRESHOLD
        ? 0
        : shippingAddress.deliveryZone === "OUTSIDE_DHAKA"
          ? settings.OUTSIDE_DHAKA
          : settings.INSIDE_DHAKA;

    const taxRate = Number(settings.taxRate) || 0;
    const taxAmount = Number(((discountedSubtotal * taxRate) / 100).toFixed(2));
    const total = Number(
      (discountedSubtotal + deliveryFee + taxAmount).toFixed(2),
    );

    const orderId = `ORD-2026-${Math.floor(1000 + Math.random() * 9000)}`;
    const isCOD = paymentMethod === "COD";

    const newOrder = {
      id: orderId,
      customerId: customer.id,
      customerName: shippingAddress.fullName,
      customerEmail: customer.email,
      shippingAddress,
      paymentMethod,
      paymentStatus: isCOD ? "Unpaid (COD)" : "Awaiting Payment",
      status: isCOD ? "Confirmed" : "Pending",
      subtotal,
      discount,
      deliveryFee,
      taxRate,
      taxAmount,
      total,
      couponCode: appliedCoupon ? appliedCoupon.code : null,
      items: verifiedItems,
      timeline: [
        {
          status: "Pending",
          note: "Order placed by customer",
          at: new Date().toISOString(),
        },
        ...(isCOD
          ? [
              {
                status: "Confirmed",
                note: "Cash on Delivery confirmed",
                at: new Date().toISOString(),
              },
            ]
          : []),
      ],
      createdAt: new Date().toISOString(),
    };

    await database.collection("orders").insertOne(newOrder);
    res.json({ success: true, order: newOrder });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Internal Stripe Webhook Handoff (Protected by x-internal-secret)
app.post(
  "/api/orders/:orderId/payment-status",
  requireInternalSecret,
  async (req, res) => {
    const database = await connectToMongoDB();
    const { orderId } = req.params;
    const { status } = req.body; // "PAID" | "FAILED"

    const order = await database.collection("orders").findOne({ id: orderId });
    if (!order) return res.status(404).json({ message: "Order not found" });

    if (status === "PAID" && order.paymentStatus !== "Paid") {
      const updatedItems = order.items.map((i) => ({
        ...i,
        subOrderStatus: "Confirmed",
      }));
      await database.collection("orders").updateOne(
        { id: orderId },
        {
          $set: {
            paymentStatus: "Paid",
            status: "Confirmed",
            items: updatedItems,
          },
          $push: {
            timeline: {
              status: "Confirmed",
              note: "Payment confirmed via Stripe Webhook",
              at: new Date().toISOString(),
            },
          },
        },
      );
    } else if (status === "FAILED" && order.status !== "Cancelled") {
      for (const item of order.items) {
        await database
          .collection("products")
          .updateOne(
            { id: item.productId },
            { $inc: { stock: item.quantity, soldCount: -item.quantity } },
          );
      }
      const cancelledItems = order.items.map((i) => ({
        ...i,
        subOrderStatus: "Cancelled",
      }));
      await database.collection("orders").updateOne(
        { id: orderId },
        {
          $set: {
            paymentStatus: "Failed",
            status: "Cancelled",
            items: cancelledItems,
          },
          $push: {
            timeline: {
              status: "Cancelled",
              note: "Online payment failed/expired; reserved stock restored",
              at: new Date().toISOString(),
            },
          },
        },
      );
    }

    res.json({ success: true });
  },
);

app.get("/api/orders/:orderId", requireAuth, async (req, res) => {
  const database = await connectToMongoDB();
  const order = await database
    .collection("orders")
    .findOne({ id: req.params.orderId });
  if (!order) return res.status(404).json({ message: "Order not found" });

  const roles = req.user.roles || [];
  const isOwner = order.customerId === req.user.id;
  const isAdmin = roles.includes("admin");
  const isVendorInOrder =
    roles.includes("vendor") &&
    order.items.some((i) => i.vendorId === req.user.vendorId);

  if (!isOwner && !isAdmin && !isVendorInOrder) {
    return res.status(403).json({ message: "Unauthorized access to order." });
  }

  res.json(order);
});

app.post("/api/orders/:orderId/cancel", requireAuth, async (req, res) => {
  const database = await connectToMongoDB();
  const order = await database
    .collection("orders")
    .findOne({ id: req.params.orderId, customerId: req.user.id });

  if (!order)
    return res
      .status(404)
      .json({ success: false, message: "Order not found." });
  if (!["Pending", "Confirmed", "Processing"].includes(order.status)) {
    return res
      .status(400)
      .json({ success: false, message: "Shipped orders cannot be cancelled." });
  }

  for (const item of order.items) {
    await database
      .collection("products")
      .updateOne(
        { id: item.productId },
        { $inc: { stock: item.quantity, soldCount: -item.quantity } },
      );
  }

  const cancelledItems = order.items.map((i) => ({
    ...i,
    subOrderStatus: "Cancelled",
  }));
  await database.collection("orders").updateOne(
    { id: order.id },
    {
      $set: { status: "Cancelled", items: cancelledItems },
      $push: {
        timeline: {
          status: "Cancelled",
          note: "Cancelled by customer prior to shipment",
          at: new Date().toISOString(),
        },
      },
    },
  );

  res.json({ success: true });
});

app.post("/api/orders/:orderId/refund", requireAuth, async (req, res) => {
  const database = await connectToMongoDB();
  const order = await database
    .collection("orders")
    .findOne({ id: req.params.orderId, customerId: req.user.id });

  if (!order || order.status !== "Delivered") {
    return res
      .status(400)
      .json({ success: false, message: "Only delivered orders qualify." });
  }

  const deliveredEvent = [...order.timeline]
    .reverse()
    .find((t) => t.status === "Delivered");
  const diffDays =
    (Date.now() - new Date(deliveredEvent?.at || order.createdAt).getTime()) /
    86400000;
  if (diffDays > 7) {
    return res
      .status(400)
      .json({ success: false, message: "7-day refund window expired." });
  }

  await database.collection("orders").updateOne(
    { id: order.id },
    {
      $set: { status: "Refund Requested" },
      $push: {
        timeline: {
          status: "Refund Requested",
          note: `Refund requested: ${req.body.reason}`,
          at: new Date().toISOString(),
        },
      },
    },
  );

  await database.collection("refundRequests").insertOne({
    id: `ref-${Date.now()}`,
    orderId: order.id,
    customerId: req.user.id,
    customerName: order.customerName,
    amount: order.total,
    reason: String(req.body.reason || "").trim(),
    status: "Pending",
    createdAt: new Date().toISOString(),
  });

  res.json({ success: true });
});

app.post("/api/reviews", requireAuth, async (req, res) => {
  const database = await connectToMongoDB();
  const { productId, rating, comment } = req.body;

  const delivered = await database.collection("orders").findOne({
    customerId: req.user.id,
    status: "Delivered",
    "items.productId": productId,
  });
  if (!delivered) {
    return res.status(403).json({
      success: false,
      message: "Only customers with a delivered order can review this product.",
    });
  }

  await database.collection("reviews").insertOne({
    id: `rev-${Date.now()}`,
    productId,
    userId: req.user.id,
    userName: req.user.name,
    rating: Math.min(5, Math.max(1, Number(rating) || 5)),
    comment: String(comment || "").trim(),
    createdAt: new Date().toISOString(),
  });

  const allReviews = await database
    .collection("reviews")
    .find({ productId })
    .toArray();
  const avg = Number(
    (allReviews.reduce((s, r) => s + r.rating, 0) / allReviews.length).toFixed(
      1,
    ),
  );
  await database
    .collection("products")
    .updateOne(
      { id: productId },
      { $set: { rating: avg, reviewsCount: allReviews.length } },
    );

  res.json({ success: true });
});

// ---------------------------------------------------------------------------
// 5. Vendor Seller Center Routes (Scoped strictly to req.user.vendorId)
// ---------------------------------------------------------------------------
app.get(
  "/api/vendor/snapshot",
  requireAuth,
  requireRole("vendor"),
  async (req, res) => {
    const database = await connectToMongoDB();
    const vendor = await database
      .collection("vendors")
      .findOne({ id: req.user.vendorId });
    if (!vendor)
      return res.status(404).json({ message: "Vendor shop not found." });

    const [products, rawOrders, allReviews] = await Promise.all([
      database.collection("products").find({ vendorId: vendor.id }).toArray(),
      database
        .collection("orders")
        .find({ "items.vendorId": vendor.id })
        .sort({ createdAt: -1 })
        .toArray(),
      database.collection("reviews").find({}).toArray(),
    ]);

    const productIds = new Set(products.map((p) => p.id));
    const subOrders = rawOrders.map((order) => {
      const items = order.items.filter((i) => i.vendorId === vendor.id);
      const grossTotal = items.reduce((s, i) => s + i.price * i.quantity, 0);
      return {
        ...order,
        items,
        grossTotal,
        subOrderStatus: items[0]?.subOrderStatus || order.status,
      };
    });

    const activeOrders = subOrders.filter(
      (o) => o.subOrderStatus !== "Cancelled",
    );
    const grossSales = activeOrders.reduce((s, o) => s + o.grossTotal, 0);
    const commissionAmount = Number(
      ((grossSales * vendor.commissionRate) / 100).toFixed(2),
    );
    const netEarnings = Number((grossSales - commissionAmount).toFixed(2));

    res.json({
      vendor,
      products,
      subOrders,
      reviews: allReviews
        .filter((r) => productIds.has(r.productId))
        .map((r) => ({
          ...r,
          productName:
            products.find((p) => p.id === r.productId)?.name || "Product",
        })),
      kpis: {
        totalProducts: products.length,
        pendingOrders: subOrders.filter((o) =>
          ["Pending", "Confirmed", "Processing"].includes(o.subOrderStatus),
        ).length,
        grossSales,
        commissionRate: vendor.commissionRate,
        commissionAmount,
        netEarnings,
      },
      monthlySales: [
        { label: "Jul", value: 420 },
        { label: "Aug", value: 680 },
        { label: "Sep", value: 590 },
        { label: "Oct", value: 840 },
        { label: "Nov", value: 1120 },
        { label: "Dec", value: Math.max(950, Math.round(grossSales)) },
      ],
    });
  },
);

app.post(
  "/api/vendor/products",
  requireAuth,
  requireRole("vendor"),
  async (req, res) => {
    const database = await connectToMongoDB();
    const vendor = await database
      .collection("vendors")
      .findOne({ id: req.user.vendorId });
    if (!vendor || vendor.status !== "approved") {
      return res.status(403).json({
        success: false,
        message: "Your seller shop is suspended or not approved.",
      });
    }

    const cat = await database
      .collection("categories")
      .findOne({ slug: req.body.categorySlug });
    const img = req.body.image?.trim() || "https://unsplash.com";

    const newProduct = {
      id: `prod-${Date.now()}`,
      name: String(req.body.name || "").trim(),
      slug: `${slugify(req.body.name)}-${Date.now().toString().slice(-4)}`,
      category: cat ? cat.name : "Electronics & Gadgets",
      categorySlug: cat ? cat.slug : "electronics",
      price: Number(req.body.price),
      oldPrice: req.body.oldPrice ? Number(req.body.oldPrice) : null,
      stock: Number(req.body.stock) || 0,
      soldCount: 0,
      rating: 5.0,
      reviewsCount: 0,
      status: req.body.status === "draft" ? "draft" : "published",
      vendorId: vendor.id,
      vendor: { id: vendor.id, name: vendor.name, slug: vendor.slug },
      image: img,
      images: [img],
      description: String(req.body.description || "").trim(),
      specifications: [],
      createdAt: new Date().toISOString(),
    };

    await database.collection("products").insertOne(newProduct);
    res.json({ success: true, product: newProduct });
  },
);

app.patch(
  "/api/vendor/products/:productId",
  requireAuth,
  requireRole("vendor"),
  async (req, res) => {
    const database = await connectToMongoDB();
    const vendor = await database
      .collection("vendors")
      .findOne({ id: req.user.vendorId });
    if (!vendor || vendor.status !== "approved") {
      return res.status(403).json({
        success: false,
        message: "Your seller shop is suspended or not approved.",
      });
    }

    const cat = await database
      .collection("categories")
      .findOne({ slug: req.body.categorySlug });
    const img = req.body.image?.trim();

    const result = await database.collection("products").updateOne(
      { id: req.params.productId, vendorId: req.user.vendorId },
      {
        $set: {
          name: String(req.body.name || "").trim(),
          category: cat ? cat.name : "Electronics & Gadgets",
          categorySlug: cat ? cat.slug : "electronics",
          price: Number(req.body.price),
          oldPrice: req.body.oldPrice ? Number(req.body.oldPrice) : null,
          stock: Number(req.body.stock) || 0,
          status: req.body.status === "draft" ? "draft" : "published",
          description: String(req.body.description || "").trim(),
          ...(img ? { image: img, images: [img] } : {}),
        },
      },
    );

    if (!result.matchedCount) {
      return res.status(403).json({
        success: false,
        message: "Product not found or unauthorized.",
      });
    }
    res.json({ success: true });
  },
);

app.patch(
  "/api/vendor/orders/:orderId/status",
  requireAuth,
  requireRole("vendor"),
  async (req, res) => {
    const database = await connectToMongoDB();
    const { nextStatus } = req.body;
    const order = await database.collection("orders").findOne({
      id: req.params.orderId,
      "items.vendorId": req.user.vendorId,
    });

    if (!order)
      return res
        .status(404)
        .json({ success: false, message: "Order not found." });

    const updatedItems = order.items.map((item) =>
      item.vendorId === req.user.vendorId
        ? { ...item, subOrderStatus: nextStatus }
        : item,
    );

    await database.collection("orders").updateOne(
      { id: order.id },
      {
        $set: { status: nextStatus, items: updatedItems },
        $push: {
          timeline: {
            status: nextStatus,
            note: `Updated to ${nextStatus} by seller`,
            at: new Date().toISOString(),
          },
        },
      },
    );

    await logAdminAudit(
      database,
      `${req.user.name} (Vendor)`,
      `Updated Sub-Order Status -> ${nextStatus}`,
      order.id,
    );

    res.json({ success: true });
  },
);

// ---------------------------------------------------------------------------
// 6. Admin Governance Routes (Protected by requireRole("admin"))
// ---------------------------------------------------------------------------
app.get(
  "/api/admin/snapshot",
  requireAuth,
  requireRole("admin"),
  async (_req, res) => {
    const database = await connectToMongoDB();
    const [
      users,
      vendors,
      vendorApplications,
      categories,
      products,
      orders,
      coupons,
      refundRequests,
      reviews,
      auditLogs,
      settings,
    ] = await Promise.all([
      database.collection("user").find({}).toArray(),
      database.collection("vendors").find({}).toArray(),
      database
        .collection("vendorApplications")
        .find({})
        .sort({ createdAt: -1 })
        .toArray(),
      database.collection("categories").find({}).toArray(),
      database.collection("products").find({}).toArray(),
      database.collection("orders").find({}).sort({ createdAt: -1 }).toArray(),
      database.collection("coupons").find({}).toArray(),
      database
        .collection("refundRequests")
        .find({})
        .sort({ createdAt: -1 })
        .toArray(),
      database.collection("reviews").find({}).sort({ createdAt: -1 }).toArray(),
      database.collection("auditLogs").find({}).sort({ at: -1 }).toArray(),
      database.collection("settings").findOne({ id: "global" }),
    ]);

    const totalRevenue = orders
      .filter((o) => !["Cancelled", "Refunded"].includes(o.status))
      .reduce((sum, o) => sum + o.total, 0);

    res.json({
      users: users.map((u) => ({ ...u, id: u.id || String(u._id) })),
      vendors,
      vendorApplications,
      categories,
      products,
      orders,
      coupons,
      refundRequests,
      reviews: reviews.map((r) => ({
        ...r,
        productName:
          products.find((p) => p.id === r.productId)?.name || "Product",
      })),
      auditLogs,
      settings,
      kpis: {
        totalUsers: users.length,
        approvedVendors: vendors.filter((v) => v.status === "approved").length,
        pendingApplications: vendorApplications.filter(
          (a) => a.status === "Pending",
        ).length,
        totalProducts: products.length,
        totalOrders: orders.length,
        totalRevenue,
        openRefunds: refundRequests.filter((r) => r.status === "Pending")
          .length,
      },
    });
  },
);

app.patch(
  "/api/admin/users/:email/toggle-block",
  requireAuth,
  requireRole("admin"),
  async (req, res) => {
    const database = await connectToMongoDB();
    const user = await database
      .collection("user")
      .findOne({ email: req.params.email });
    if (!user || (user.roles || []).includes("admin")) {
      return res
        .status(400)
        .json({ success: false, message: "Cannot block admin." });
    }
    const nextStatus = user.status === "blocked" ? "active" : "blocked";
    await database
      .collection("user")
      .updateOne({ email: user.email }, { $set: { status: nextStatus } });
    await logAdminAudit(
      database,
      req.user.name,
      `${nextStatus === "blocked" ? "Blocked" : "Unblocked"} User`,
      user.email,
    );
    res.json({ success: true });
  },
);

app.post(
  "/api/admin/applications/:appId/review",
  requireAuth,
  requireRole("admin"),
  async (req, res) => {
    const database = await connectToMongoDB();
    const appDoc = await database
      .collection("vendorApplications")
      .findOne({ id: req.params.appId });
    if (!appDoc) return res.status(404).json({ success: false });

    const { decision } = req.body;
    await database
      .collection("vendorApplications")
      .updateOne(
        { id: appDoc.id },
        { $set: { status: decision === "approve" ? "Approved" : "Rejected" } },
      );

    if (decision === "approve") {
      const newVendorId = `v-${Date.now().toString().slice(-4)}`;
      await database.collection("vendors").insertOne({
        id: newVendorId,
        ownerUserId: appDoc.userId,
        name: appDoc.shopName,
        slug: appDoc.shopSlug || slugify(appDoc.shopName),
        status: "approved",
        commissionRate: 10,
        rating: 5.0,
        location: appDoc.location,
        contactEmail: appDoc.applicantEmail,
        contactPhone: appDoc.contactPhone,
        description: appDoc.description,
        banner: "",
        logo: "",
        joinedAt: new Date().toISOString().slice(0, 10),
      });

      await database
        .collection("user")
        .updateOne(
          { email: appDoc.applicantEmail },
          { $addToSet: { roles: "vendor" }, $set: { vendorId: newVendorId } },
        );
      await logAdminAudit(
        database,
        req.user.name,
        "Approved Vendor",
        `${appDoc.shopName} (${newVendorId})`,
      );
    } else {
      await logAdminAudit(
        database,
        req.user.name,
        "Rejected Vendor",
        appDoc.shopName,
      );
    }

    res.json({ success: true });
  },
);

app.patch(
  "/api/admin/vendors/:vendorId",
  requireAuth,
  requireRole("admin"),
  async (req, res) => {
    const database = await connectToMongoDB();
    const { status, commissionRate } = req.body;
    await database.collection("vendors").updateOne(
      { id: req.params.vendorId },
      {
        $set: {
          status,
          commissionRate: Math.min(
            50,
            Math.max(0, Number(commissionRate) || 10),
          ),
        },
      },
    );
    await logAdminAudit(
      database,
      req.user.name,
      "Updated Vendor Policy",
      `${req.params.vendorId} -> ${status}`,
    );
    res.json({ success: true });
  },
);

app.post(
  "/api/admin/categories",
  requireAuth,
  requireRole("admin"),
  async (req, res) => {
    const database = await connectToMongoDB();
    const { name, subCategoriesRaw } = req.body;
    const subCategories = subCategoriesRaw
      ? String(subCategoriesRaw)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : ["General"];

    await database.collection("categories").insertOne({
      id: `cat-${Date.now()}`,
      name: name.trim(),
      slug: slugify(name),
      subCategories,
    });
    await logAdminAudit(
      database,
      req.user.name,
      "Created Category",
      name.trim(),
    );
    res.json({ success: true });
  },
);

app.delete(
  "/api/admin/categories/:categoryId",
  requireAuth,
  requireRole("admin"),
  async (req, res) => {
    const database = await connectToMongoDB();
    await database
      .collection("categories")
      .deleteOne({ id: req.params.categoryId });
    await logAdminAudit(
      database,
      req.user.name,
      "Deleted Category",
      req.params.categoryId,
    );
    res.json({ success: true });
  },
);

app.patch(
  "/api/admin/products/:productId/toggle",
  requireAuth,
  requireRole("admin"),
  async (req, res) => {
    const database = await connectToMongoDB();
    const prod = await database
      .collection("products")
      .findOne({ id: req.params.productId });
    if (!prod) return res.status(404).json({ success: false });

    const nextStatus = prod.status === "published" ? "unlisted" : "published";
    await database
      .collection("products")
      .updateOne({ id: prod.id }, { $set: { status: nextStatus } });
    await logAdminAudit(
      database,
      req.user.name,
      `Set Product ${nextStatus}`,
      prod.name,
    );
    res.json({ success: true });
  },
);

app.post(
  "/api/admin/coupons",
  requireAuth,
  requireRole("admin"),
  async (req, res) => {
    const database = await connectToMongoDB();
    const code = String(req.body.code || "")
      .trim()
      .toUpperCase();
    await database.collection("coupons").insertOne({
      id: `cpn-${Date.now()}`,
      code,
      description: `${req.body.type === "percentage" ? `${req.body.value}%` : `$${req.body.value}`} off`,
      type: req.body.type || "percentage",
      value: Number(req.body.value) || 10,
      minOrderAmount: Number(req.body.minOrderAmount) || 0,
      maxDiscount: Number(req.body.maxDiscount) || 50,
      usageLimit: Number(req.body.usageLimit) || 100,
      usedCount: 0,
      expiresAt: req.body.expiresAt || "2027-12-31",
      isActive: true,
    });
    await logAdminAudit(database, req.user.name, "Created Coupon", code);
    res.json({ success: true });
  },
);

app.patch(
  "/api/admin/coupons/:couponId/toggle",
  requireAuth,
  requireRole("admin"),
  async (req, res) => {
    const database = await connectToMongoDB();
    const cpn = await database
      .collection("coupons")
      .findOne({ id: req.params.couponId });
    if (!cpn) return res.status(404).json({ success: false });

    await database
      .collection("coupons")
      .updateOne({ id: cpn.id }, { $set: { isActive: !cpn.isActive } });
    await logAdminAudit(database, req.user.name, "Toggled Coupon", cpn.code);
    res.json({ success: true });
  },
);

app.post(
  "/api/admin/refunds/:refundId/resolve",
  requireAuth,
  requireRole("admin"),
  async (req, res) => {
    const database = await connectToMongoDB();
    const refDoc = await database
      .collection("refundRequests")
      .findOne({ id: req.params.refundId });
    if (!refDoc) return res.status(404).json({ success: false });

    const { decision } = req.body;
    await database
      .collection("refundRequests")
      .updateOne(
        { id: refDoc.id },
        { $set: { status: decision === "approve" ? "Approved" : "Rejected" } },
      );

    const order = await database
      .collection("orders")
      .findOne({ id: refDoc.orderId });
    if (order) {
      if (decision === "approve") {
        for (const item of order.items) {
          await database
            .collection("products")
            .updateOne(
              { id: item.productId },
              { $inc: { stock: item.quantity } },
            );
        }
        await database.collection("orders").updateOne(
          { id: order.id },
          {
            $set: { status: "Refunded", paymentStatus: "Refunded" },
            $push: {
              timeline: {
                status: "Refunded",
                note: "Refund approved by Admin",
                at: new Date().toISOString(),
              },
            },
          },
        );
      } else {
        await database.collection("orders").updateOne(
          { id: order.id },
          {
            $set: { status: "Delivered" },
            $push: {
              timeline: {
                status: "Delivered",
                note: "Refund declined by Admin",
                at: new Date().toISOString(),
              },
            },
          },
        );
      }
    }

    await logAdminAudit(
      database,
      req.user.name,
      `${decision === "approve" ? "Approved" : "Rejected"} Refund`,
      refDoc.orderId,
    );
    res.json({ success: true });
  },
);

app.delete(
  "/api/admin/reviews/:reviewId",
  requireAuth,
  requireRole("admin"),
  async (req, res) => {
    const database = await connectToMongoDB();
    const rev = await database
      .collection("reviews")
      .findOne({ id: req.params.reviewId });
    if (rev) {
      await database.collection("reviews").deleteOne({ id: rev.id });
      const remaining = await database
        .collection("reviews")
        .find({ productId: rev.productId })
        .toArray();
      const avg = remaining.length
        ? Number(
            (
              remaining.reduce((s, r) => s + r.rating, 0) / remaining.length
            ).toFixed(1),
          )
        : 0;
      await database
        .collection("products")
        .updateOne(
          { id: rev.productId },
          { $set: { reviewsCount: remaining.length, rating: avg } },
        );
      await logAdminAudit(database, req.user.name, "Removed Review", rev.id);
    }
    res.json({ success: true });
  },
);

app.patch(
  "/api/admin/settings",
  requireAuth,
  requireRole("admin"),
  async (req, res) => {
    const database = await connectToMongoDB();
    await database.collection("settings").updateOne(
      { id: "global" },
      {
        $set: {
          siteName: req.body.siteName || "Vendora",
          supportEmail: req.body.supportEmail || "support@vendora.bd",
          INSIDE_DHAKA: Number(req.body.INSIDE_DHAKA) || 2,
          OUTSIDE_DHAKA: Number(req.body.OUTSIDE_DHAKA) || 5,
          FREE_DELIVERY_THRESHOLD:
            Number(req.body.FREE_DELIVERY_THRESHOLD) || 50,
        },
      },
      { upsert: true },
    );
    await logAdminAudit(
      database,
      req.user.name,
      "Updated Platform Settings",
      "Global Config",
    );
    res.json({ success: true });
  },
);
// Customer: Update Profile (Name & Phone) in Better Auth 'user' collection
app.patch("/api/account/profile", requireAuth, async (req, res) => {
  const database = await connectToMongoDB();
  const name = String(req.body.name || "").trim();
  const phone = String(req.body.phone || "").trim();

  if (name.length < 2) {
    return res
      .status(400)
      .json({ success: false, message: "Name must be at least 2 characters." });
  }

  await database
    .collection("user")
    .updateOne({ email: req.user.email }, { $set: { name, phone } });

  res.json({ success: true });
});

// Vendor: Update Shop Profile in 'vendors' collection
app.patch(
  "/api/vendor/settings",
  requireAuth,
  requireRole("vendor"),
  async (req, res) => {
    const database = await connectToMongoDB();
    const { name, location, contactPhone, description } = req.body;

    if (!name?.trim()) {
      return res
        .status(400)
        .json({ success: false, message: "Shop name is required." });
    }

    await database.collection("vendors").updateOne(
      { id: req.user.vendorId },
      {
        $set: {
          name: name.trim(),
          slug: slugify(name),
          location: String(location || "").trim(),
          contactPhone: String(contactPhone || "").trim(),
          description: String(description || "").trim(),
        },
      },
    );

    res.json({ success: true });
  },
);

// Public: Save Contact Support Inquiry + Notify via Resend
app.post("/api/contact", async (req, res) => {
  const database = await connectToMongoDB();
  const { name, email, message } = req.body;

  if (!name?.trim() || !email?.trim() || !message?.trim()) {
    return res
      .status(400)
      .json({ success: false, message: "All fields are required." });
  }

  await database.collection("contactMessages").insertOne({
    id: `msg-${Date.now()}`,
    name: name.trim(),
    email: email.trim(),
    message: message.trim(),
    createdAt: new Date().toISOString(),
  });

  const settings = await database
    .collection("settings")
    .findOne({ id: "global" });
  if (settings?.supportEmail) {
    await createNotificationAndEmail(database, {
      email: settings.supportEmail,
      title: `New Support Inquiry from ${name.trim()}`,
      message: `From: ${email.trim()}\n\n${message.trim()}`,
    });
  }

  res.json({ success: true });
});

// ---------------------------------------------------------------------------
// 7. Start Server & Graceful Shutdown
// ---------------------------------------------------------------------------
connectToMongoDB()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Vendora API server running on http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.dir(err);
    process.exit(1);
  });

process.on("SIGINT", async () => {
  await disconnectFromMongoDB();
  process.exit(0);
});

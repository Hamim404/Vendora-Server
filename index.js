import "dotenv/config";
import express from "express";
import cors from "cors";
import { MongoClient, ServerApiVersion } from "mongodb";

const app = express();
const PORT = process.env.PORT || 5000;
const NEXT_APP_URL = process.env.NEXT_APP_URL || "http://localhost:3000";
const INTERNAL_API_SECRET = process.env.INTERNAL_API_SECRET || "";
const MONGODB_URI = process.env.MONGODB_URI;

if (!MONGODB_URI) {
  console.error("Missing MONGODB_URI in vendora-server/.env");
  process.exit(1);
}

app.use(
  cors({
    origin: NEXT_APP_URL,
    credentials: true,
  }),
);
app.use(express.json());

// Official MongoDB Node.js Driver Setup
const client = new MongoClient(MONGODB_URI, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

let db;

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

// Zero-Trust Session & Role Middlewares (Used in Phase B3 routes)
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

// Health Check Endpoint
app.get("/api/health", async (_req, res) => {
  try {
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
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message });
  }
});

// Start Server & Handle Graceful Shutdown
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

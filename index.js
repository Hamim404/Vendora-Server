import "dotenv/config";
import express from "express";
import cors from "cors";
import { MongoClient } from "mongodb";

const app = express();
const PORT = process.env.PORT || 5000;
const NEXT_APP_URL = process.env.NEXT_APP_URL || "http://localhost:3000";
const INTERNAL_API_SECRET = process.env.INTERNAL_API_SECRET || "";

app.use(
  cors({
    origin: NEXT_APP_URL,
    credentials: true,
  }),
);
app.use(express.json());

// Singleton MongoDB Atlas connection
const client = new MongoClient(process.env.MONGODB_URI);
await client.connect();
const db = client.db("vendora");
console.log("Connected to MongoDB Atlas (vendora)");

// Middleware: Verify caller session via Next.js Better Auth (/api/auth/get-session)
async function requireAuth(req, res, next) {
  try {
    const cookie = req.headers.cookie || "";
    const response = await fetch(`${NEXT_APP_URL}/api/auth/get-session`, {
      headers: { cookie },
    });
    if (!response.ok) {
      return res.status(401).json({ message: "Unauthorized" });
    }
    const data = await response.json();
    if (!data?.user) {
      return res.status(401).json({ message: "Unauthorized" });
    }
    if (data.user.status === "blocked") {
      return res.status(403).json({ message: "Account is blocked" });
    }
    req.user = data.user;
    next();
  } catch (err) {
    res.status(401).json({ message: "Session verification failed" });
  }
}

// Middleware: Protect internal Next.js webhook -> Express calls
function requireInternalSecret(req, res, next) {
  const secret = req.headers["x-internal-secret"];
  if (!INTERNAL_API_SECRET || secret !== INTERNAL_API_SECRET) {
    return res.status(403).json({ message: "Invalid internal API secret" });
  }
  next();
}

app.get("/api/health", async (_req, res) => {
  const productsCount = await db.collection("products").countDocuments();
  res.json({ ok: true, database: "vendora", productsCount });
});

app.listen(PORT, () => {
  console.log(`Vendora API server running on http://localhost:${PORT}`);
});

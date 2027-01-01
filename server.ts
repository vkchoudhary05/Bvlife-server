/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import path from "path";
import "./server/env.js";

import express from "express";
import cors from "cors";

// Import custom middleware
import { requestLogger, errorHandler } from "./server/middleware/errorMiddleware.js";

// Import modular routes
import { authRouter } from "./server/routes/authRoutes.js";
import { productRouter } from "./server/routes/productRoutes.js";
import { orderRouter } from "./server/routes/orderRoutes.js";
import { aiRouter } from "./server/routes/aiRoutes.js";
import { doctorRouter } from "./server/routes/doctorRoutes.js";
import { affiliateRouter } from "./server/routes/affiliateRoutes.js";
import { affiliateService } from "./server/services/affiliateService.js";
import { db } from "./server/dbManager.js";
import { isMysqlConfigured, getMysqlConfig } from "./server/mysqlClient.js";
import { authenticateToken, requireAdmin } from "./server/middleware/authMiddleware.js";
import { rateLimiter } from "./server/middleware/rateLimitMiddleware.js";
import { serveMedia, absolutizeMediaUrls, externalizeRequestImages } from "./server/mediaStore.js";

const app = express();
const PORT = Number(process.env.PORT || 5000);

// Global Middleware
const configuredOrigins = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map(origin => origin.trim())
  .filter(Boolean);
const allowedOrigins = new Set([
  'https://bvlife.in',
  'https://www.bvlife.in',
  ...configuredOrigins
]);
try {
  const appOrigin = process.env.APP_URL ? new URL(process.env.APP_URL).origin : '';
  if (appOrigin && appOrigin !== 'null') {
    allowedOrigins.add(appOrigin);
    const appUrl = new URL(appOrigin);
    if (appUrl.hostname === 'bvlife.in') allowedOrigins.add(`${appUrl.protocol}//www.bvlife.in`);
    if (appUrl.hostname === 'www.bvlife.in') allowedOrigins.add(`${appUrl.protocol}//bvlife.in`);
  }
} catch {
  console.warn('APP_URL is not a valid URL; CORS will use the configured origin allowlist.');
}
app.use(cors({
  origin(origin, callback) {
    if (!origin) return callback(null, true);
    const isLocalDevelopmentOrigin = process.env.NODE_ENV !== 'production' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
    callback(null, isLocalDevelopmentOrigin || allowedOrigins.has(origin));
  },
  credentials: false
}));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '1mb', extended: true }));
app.use(requestLogger);

// Uploaded images are served from the media store with long-lived caching.
// Registered before the MySQL refresh below, which images do not need.
app.get("/api/media/:file", serveMedia);

// JSON responses carry absolute image URLs, because the storefront runs on a
// different host than this API.
app.use("/api", absolutizeMediaUrls);

// Admin uploads arrive as Base64; store each image once and keep only its URL.
// Limited to catalogue content: appointment photos and AI uploads stay private.
app.use(["/api/products", "/api/blogs", "/api/doctors", "/api/settings"], (req, res, next) => {
  if (req.method === "POST" || req.method === "PUT" || req.method === "PATCH") {
    return externalizeRequestImages(req, res, next);
  }
  next();
});

// =========================================================================
// APPROACH 1: DATABASE-FIRST / SINGLE SOURCE OF TRUTH MIDDLEWARE
// =========================================================================
// Ensures that whenever an API request is received, any external updates directly
// made to the MySQL database (e.g. via phpMyAdmin, Workbench, CLI, etc.)
// are immediately fetched directly from MySQL without relying on data/db.json!
app.use(async (req, res, next) => {
  if (req.path.startsWith("/api") && req.path !== "/api/health") {
    try {
      if (isMysqlConfigured()) {
        // Wait only until the first sync after startup; after that, answer from
        // memory at once and let the periodic refresh run in the background.
        const refresh = db.refreshFromMysql(false);
        if (!db.hasSyncedFromMysql()) await refresh;
      }
    } catch (err) {
      console.warn("MySQL live fetch check warning:", err);
    }
  }
  next();
});

// Health check route
app.get("/api/health", (req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

// Keep the sitemap current with products and articles managed in the store.
app.get("/sitemap.xml", (req, res) => {
  const configuredSiteUrl = (process.env.APP_URL || "https://bvlife.in").trim();
  const siteUrl = /^https?:\/\//i.test(configuredSiteUrl) && !configuredSiteUrl.includes("your-domain.example")
    ? configuredSiteUrl.replace(/\/+$/, "")
    : "https://bvlife.in";
  const escapeXml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\"/g, "&quot;").replace(/'/g, "&apos;");
  const staticPaths = ["/", "/shop", "/about", "/contact", "/blog", "/faqs", "/shipping", "/refund", "/privacy", "/terms"];
  const productPaths = db.getProducts().map(product => `/product?id=${encodeURIComponent(product.id)}`);
  const blogPaths = db.getBlogs().map(blog => `/blog-post?id=${encodeURIComponent(blog.id)}`);
  const urls = [...staticPaths, ...productPaths, ...blogPaths]
    .map(route => `  <url><loc>${escapeXml(`${siteUrl}${route}`)}</loc></url>`)
    .join("\n");

  res.type("application/xml").send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>`);
});

// Database status check
app.get("/api/db/status", authenticateToken, requireAdmin, (req, res) => {
  const configured = isMysqlConfigured();
  const config = configured ? getMysqlConfig() : null;
  res.json({
    mode: configured ? "mysql" : "local_file",
    mysqlConfigured: configured,
    architecture: "Approach 1: Single Source of Truth (Database-First Architecture)",
    dataSource: configured ? "Live MySQL Database" : "Local JSON Fallback (data/db.json)",
    bypassedFile: configured ? "data/db.json is completely bypassed" : "using fallback data/db.json because MySQL environment variables are not set",
    databaseHost: config?.host || null,
    databaseName: config?.database || null,
    databasePort: config?.port || null,
    singleSourceOfTruth: true,
    timestamp: new Date().toISOString()
  });
});

// Manual instant sync endpoint
app.post("/api/db/sync-now", authenticateToken, requireAdmin, rateLimiter(3, 60_000), async (req, res) => {
  try {
    const success = await db.refreshFromMysql(true);
    res.json({
      success,
      message: success 
        ? "Successfully refreshed data directly from live MySQL database!" 
        : "MySQL credentials not configured or database unreachable. Using local file store.",
      timestamp: new Date().toISOString()
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to synchronize from MySQL" });
  }
});

// Mount modular API routes
app.use(authRouter);
app.use(productRouter);
app.use(orderRouter);
app.use(aiRouter);
app.use(doctorRouter);
app.use(affiliateRouter);

// Public production referral URL. Local Vite development uses the matching SPA
// route and proxies its tracking call through /api.
app.get('/r/:code', rateLimiter(60), (req, res) => {
  try {
    const result = affiliateService.trackReferral(req.params.code, {
      ip: req.ip,
      userAgent: req.get('user-agent')
    });
    res.setHeader('Set-Cookie', affiliateService.referralCookie(result.token, process.env.NODE_ENV === 'production'));
    res.redirect(302, '/');
  } catch {
    res.redirect(302, '/');
  }
});

// Global Error Handler
app.use(errorHandler);

// ==========================================
// VITE DEVELOPMENT MIDDLEWARE / PRODUCTION STATIC SERVING
// ==========================================

async function startServer() {
  const isStandaloneApi = process.env.STANDALONE_API === "true";

  if (isStandaloneApi) {
    console.log("Starting server in Standalone API-only mode (No Vite or static frontend serving)...");
  } else if (process.env.NODE_ENV !== "production") {
    console.log("Starting server in development mode with Vite middleware...");
    try {
      const { createServer: createViteServer } = await import("vite");
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: "spa",
      });
      app.use(vite.middlewares);
    } catch (err) {
      console.warn("Vite is not available in backend. Defaulting to standalone mode.");
    }
  } else {
    console.log("Starting server in production mode serving static frontend...");
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  // Support any port via the PORT environment variable, defaulting to 5000 for local standalone backend
  const portToUse = process.env.PORT ? parseInt(process.env.PORT, 10) : PORT;

  app.listen(portToUse, "0.0.0.0", () => {
    console.log(`[BV Life Backend] Production-grade server is running on host 0.0.0.0 and port ${portToUse}`);
  });
}

startServer();

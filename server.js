require("dotenv").config();
const express = require("express");
const Database = require("better-sqlite3");
const crypto = require("crypto");
const passport = require("passport");
const GoogleStrategy = require("passport-google-oauth20").Strategy;
const GitHubStrategy = require("passport-github2").Strategy;
const jwt = require("jsonwebtoken");
const cookieParser = require("cookie-parser");
const bcrypt = require("bcrypt");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const cors = require("cors");
const morgan = require("morgan");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3003;
const DB_DIR = process.env.DB_DIR || "./data";

// Environment variables for OAuth and JWT
const JWT_SECRET = process.env.JWT_SECRET;
const LOG_LEVEL = process.env.LOG_LEVEL || "info";
const CORS_ORIGIN = process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(",") : ["http://localhost:3000", "http://localhost:3003"];

// Validate JWT_SECRET at startup
if (!JWT_SECRET || JWT_SECRET === "your-secret-key-change-in-production" || JWT_SECRET.length < 32) {
  console.error("\n❌ FATAL ERROR: Invalid or missing JWT_SECRET");
  console.error("\nJWT_SECRET must be:");
  console.error("  - Set in your .env file");
  console.error("  - At least 32 characters long");
  console.error("  - A cryptographically secure random string");
  console.error("\nGenerate a secure secret with:");
  console.error("  node -e \"console.log(require('crypto').randomBytes(32).toString('base64'))\"\n");
  process.exit(1);
}
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID;
const GITHUB_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
const POST_LOGIN_REDIRECT_URL = process.env.POST_LOGIN_REDIRECT_URL || "/";

// Ensure data directory exists
if (!fs.existsSync(DB_DIR)) {
  fs.mkdirSync(DB_DIR, { recursive: true });
}

// Security middleware
app.use(helmet());
app.use(cors({
  origin: CORS_ORIGIN,
  credentials: true
}));

// Request logging
if (LOG_LEVEL === "info" || LOG_LEVEL === "debug") {
  app.use(morgan("combined"));
}

// Rate limiting for authentication endpoints
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 5, // 5 requests per window
  message: { code: "RATE_LIMIT_EXCEEDED", message: "Too many authentication attempts, please try again later" },
  standardHeaders: true,
  legacyHeaders: false,
});

// Rate limiting for task API endpoints
const taskLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 100, // 100 requests per minute
  message: { code: "RATE_LIMIT_EXCEEDED", message: "Too many requests, please try again later" },
  standardHeaders: true,
  legacyHeaders: false,
});

app.use(express.json({ limit: '50mb' })); // Increased limit for bulk import
app.use(cookieParser());

// Serve static files from public directory
app.use(express.static("public"));

// Store for user database connections (userId -> { db, lastUsed })
const userDatabases = new Map();
const DB_IDLE_TIMEOUT = 30 * 60 * 1000; // 30 minutes

// Initialize a user's database
function getUserDatabase(userId) {
  if (!userDatabases.has(userId)) {
    const dbPath = path.join(DB_DIR, `${userId}.db`);
    const db = new Database(dbPath);
    db.pragma("journal_mode = WAL");

    // Create tables if they don't exist
    db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT,
        completed INTEGER DEFAULT 0,
        archived INTEGER DEFAULT 0,
        priority INTEGER DEFAULT 0,
        due_date TEXT,
        tags TEXT,
        metadata TEXT,
        parent_id TEXT,
        completion_date TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_completed ON tasks(completed);
      CREATE INDEX IF NOT EXISTS idx_tasks_priority ON tasks(priority);
      CREATE INDEX IF NOT EXISTS idx_tasks_due_date ON tasks(due_date);
      CREATE INDEX IF NOT EXISTS idx_tasks_parent_id ON tasks(parent_id);
    `);

    userDatabases.set(userId, { db, lastUsed: Date.now() });
  } else {
    // Update last used timestamp
    const entry = userDatabases.get(userId);
    entry.lastUsed = Date.now();
  }

  return userDatabases.get(userId).db;
}

// Cleanup idle database connections
function cleanupIdleDatabases() {
  const now = Date.now();
  for (const [userId, entry] of userDatabases.entries()) {
    if (now - entry.lastUsed > DB_IDLE_TIMEOUT) {
      try {
        entry.db.close();
        userDatabases.delete(userId);
        if (LOG_LEVEL === "debug") {
          console.log(`Closed idle database connection for user: ${userId}`);
        }
      } catch (error) {
        console.error(`Error closing database for user ${userId}:`, error);
      }
    }
  }
}

// Run cleanup every 10 minutes
setInterval(cleanupIdleDatabases, 10 * 60 * 1000);

// Initialize shared database for users and auth
const sharedDbPath = path.join(DB_DIR, "shared.db");
const db = new Database(sharedDbPath);
db.pragma("journal_mode = WAL");

// Create shared tables (users and auth only)
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    name TEXT,
    avatar_url TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS oauth_accounts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    provider_user_id TEXT NOT NULL,
    access_token TEXT,
    refresh_token TEXT,
    expires_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    UNIQUE(provider, provider_user_id)
  );

  CREATE TABLE IF NOT EXISTS auth_tokens (
    jti TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    token_type TEXT NOT NULL,
    auth_method TEXT NOT NULL,
    revoked INTEGER DEFAULT 0,
    device_name TEXT,
    access_token TEXT,
    token_prefix TEXT,
    expires_at TEXT,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS idempotency_keys (
    key TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    response_status INTEGER NOT NULL,
    response_body TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_auth_tokens_user_id ON auth_tokens(user_id);
  CREATE INDEX IF NOT EXISTS idx_auth_tokens_expires_at ON auth_tokens(expires_at);
  CREATE INDEX IF NOT EXISTS idx_auth_tokens_token_prefix ON auth_tokens(token_prefix);
  CREATE INDEX IF NOT EXISTS idx_idempotency_keys_expires_at ON idempotency_keys(expires_at);
`);

// Passport OAuth Strategies
if (GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET) {
  passport.use(
    new GoogleStrategy(
      {
        clientID: GOOGLE_CLIENT_ID,
        clientSecret: GOOGLE_CLIENT_SECRET,
        callbackURL: `${BASE_URL}/auth/v1/oauth/google/callback`,
      },
      async (accessToken, refreshToken, profile, done) => {
        try {
          const email = profile.emails[0].value;
          const name = profile.displayName;
          const avatarUrl = profile.photos?.[0]?.value;

          // Find or create user
          let user = db
            .prepare("SELECT * FROM users WHERE email = ?")
            .get(email);

          if (!user) {
            const userId = generateUUID();
            const now = nowISO();
            db.prepare(
              `INSERT INTO users (id, email, name, avatar_url, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)`
            ).run(userId, email, name, avatarUrl, now, now);
            user = { id: userId, email, name, avatar_url: avatarUrl };
          }

          // Store or update OAuth account
          const now = nowISO();
          const existing = db.prepare(
            "SELECT id FROM oauth_accounts WHERE provider = ? AND provider_user_id = ?"
          ).get("google", profile.id);

          if (existing) {
            // Update existing OAuth account
            db.prepare(
              `UPDATE oauth_accounts
               SET access_token = ?, refresh_token = ?, updated_at = ?
               WHERE provider = ? AND provider_user_id = ?`
            ).run(accessToken, refreshToken, now, "google", profile.id);
          } else {
            // Insert new OAuth account
            const oauthId = generateUUID();
            db.prepare(
              `INSERT INTO oauth_accounts
               (id, user_id, provider, provider_user_id, access_token, refresh_token, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(oauthId, user.id, "google", profile.id, accessToken, refreshToken, now, now);
          }

          return done(null, user);
        } catch (error) {
          return done(error, null);
        }
      }
    )
  );
}

if (GITHUB_CLIENT_ID && GITHUB_CLIENT_SECRET) {
  passport.use(
    new GitHubStrategy(
      {
        clientID: GITHUB_CLIENT_ID,
        clientSecret: GITHUB_CLIENT_SECRET,
        callbackURL: `${BASE_URL}/auth/v1/oauth/github/callback`,
        scope: ["user:email"],
      },
      async (accessToken, refreshToken, profile, done) => {
        try {
          // GitHub returns emails as an array
          const email = profile.emails?.[0]?.value || `${profile.username}@github.local`;
          const name = profile.displayName || profile.username;
          const avatarUrl = profile.photos?.[0]?.value;

          // Find or create user
          let user = db
            .prepare("SELECT * FROM users WHERE email = ?")
            .get(email);

          if (!user) {
            const userId = generateUUID();
            const now = nowISO();
            db.prepare(
              `INSERT INTO users (id, email, name, avatar_url, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)`
            ).run(userId, email, name, avatarUrl, now, now);
            user = { id: userId, email, name, avatar_url: avatarUrl };
          }

          // Store or update OAuth account
          const now = nowISO();
          const existing = db.prepare(
            "SELECT id FROM oauth_accounts WHERE provider = ? AND provider_user_id = ?"
          ).get("github", profile.id);

          if (existing) {
            // Update existing OAuth account
            db.prepare(
              `UPDATE oauth_accounts
               SET access_token = ?, refresh_token = ?, updated_at = ?
               WHERE provider = ? AND provider_user_id = ?`
            ).run(accessToken, refreshToken, now, "github", profile.id);
          } else {
            // Insert new OAuth account
            const oauthId = generateUUID();
            db.prepare(
              `INSERT INTO oauth_accounts
               (id, user_id, provider, provider_user_id, access_token, refresh_token, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(oauthId, user.id, "github", profile.id, accessToken, refreshToken, now, now);
          }

          return done(null, user);
        } catch (error) {
          return done(error, null);
        }
      }
    )
  );
}

// Enhanced auth middleware supporting both cookies and bearer tokens
const authMiddleware = async (req, res, next) => {
  let token = null;
  let tokenType = null;

  // Option 1: Check Authorization header (API tokens, mobile, CLI)
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    token = authHeader.substring(7);
    tokenType = "bearer";
  }
  // Option 2: Check httpOnly cookie (web browser sessions)
  else if (req.cookies.session_token) {
    token = req.cookies.session_token;
    tokenType = "session";
  }

  if (!token) {
    return res.status(401).json({
      code: "UNAUTHORIZED",
      message: "Authentication required",
    });
  }

  // For JWT tokens (session-based), verify signature
  if (tokenType === "session") {
    try {
      const decoded = jwt.verify(token, JWT_SECRET);

      // Check if token is revoked in database
      const tokenRecord = db
        .prepare("SELECT * FROM auth_tokens WHERE jti = ? AND revoked = 0")
        .get(decoded.jti);

      if (!tokenRecord) {
        return res.status(401).json({
          code: "UNAUTHORIZED",
          message: "Token invalid or revoked",
        });
      }

      // Get user info
      const user = db
        .prepare("SELECT id, email, name, avatar_url FROM users WHERE id = ?")
        .get(decoded.sub);

      if (!user) {
        return res.status(401).json({
          code: "UNAUTHORIZED",
          message: "User not found",
        });
      }

      // Update last_used_at
      db.prepare("UPDATE auth_tokens SET last_used_at = ? WHERE jti = ?").run(
        nowISO(),
        decoded.jti
      );

      req.user = user;
      req.tokenType = tokenType;
      req.userDb = getUserDatabase(user.id);
      next();
    } catch (error) {
      return res.status(401).json({
        code: "UNAUTHORIZED",
        message: "Invalid or expired token",
      });
    }
  }
  // For API keys (bearer tokens), check database directly
  else {
    // Extract token prefix (first 12 characters) for indexed lookup
    const tokenPrefix = token.substring(0, 12);

    // Query only API keys matching this prefix (indexed lookup)
    const apiKeyStmt = db.prepare(`
      SELECT at.*, u.id as user_id, u.email, u.name, u.avatar_url
      FROM auth_tokens at
      JOIN users u ON at.user_id = u.id
      WHERE at.token_type = 'api_key'
        AND at.revoked = 0
        AND at.token_prefix = ?
    `);
    const apiKeys = apiKeyStmt.all(tokenPrefix);

    // Check the provided token against candidate hashes
    let matchedKey = null;
    for (const key of apiKeys) {
      if (key.access_token && await bcrypt.compare(token, key.access_token)) {
        matchedKey = key;
        break;
      }
    }

    if (matchedKey) {
      // Check if expired
      if (matchedKey.expires_at) {
        const expiryDate = new Date(matchedKey.expires_at);
        if (expiryDate < new Date()) {
          return res.status(401).json({
            code: "UNAUTHORIZED",
            message: "API key has expired",
          });
        }
      }

      // Update last_used_at
      db.prepare(
        "UPDATE auth_tokens SET last_used_at = ? WHERE jti = ?"
      ).run(nowISO(), matchedKey.jti);

      // Set user info
      req.user = {
        id: matchedKey.user_id,
        email: matchedKey.email,
        name: matchedKey.name,
        avatar_url: matchedKey.avatar_url
      };
      req.tokenType = "bearer";
      req.userDb = getUserDatabase(matchedKey.user_id);
      next();
    } else {
      return res.status(401).json({
        code: "UNAUTHORIZED",
        message: "Invalid API key",
      });
    }
  }
};

app.use("/task/v1", taskLimiter, authMiddleware);

// Helper functions
function generateUUID() {
  return crypto.randomUUID();
}

function nowISO() {
  return new Date().toISOString();
}

function generateETag(data) {
  const hash = crypto.createHash('md5').update(JSON.stringify(data)).digest('hex');
  return `"${hash}"`;
}

// JWT Token generation utilities
function generateAccessToken(userId) {
  const jti = generateUUID();
  const token = jwt.sign(
    { sub: userId, type: "access", jti },
    JWT_SECRET,
    { expiresIn: "15m" }
  );

  // Store token in database
  const stmt = db.prepare(`
    INSERT INTO auth_tokens (jti, user_id, token_type, auth_method, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, datetime('now', '+15 minutes'))
  `);
  stmt.run(jti, userId, "access", "session", nowISO());

  return token;
}

function generateRefreshToken(userId) {
  const jti = generateUUID();
  const token = jwt.sign(
    { sub: userId, type: "refresh", jti },
    JWT_SECRET,
    { expiresIn: "30d" }
  );

  // Store token in database
  const stmt = db.prepare(`
    INSERT INTO auth_tokens (jti, user_id, token_type, auth_method, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, datetime('now', '+30 days'))
  `);
  stmt.run(jti, userId, "refresh", "session", nowISO());

  return token;
}


function taskFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    completed: Boolean(row.completed),
    archived: Boolean(row.archived),
    priority: row.priority,
    due_date: row.due_date,
    tags: row.tags ? JSON.parse(row.tags) : [],
    metadata: row.metadata ? JSON.parse(row.metadata) : {},
    parent_id: row.parent_id,
    completion_date: row.completion_date,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

// Validation helper function
function validateTaskInput(input, isUpdate = false) {
  const errors = [];

  // Title validation
  if (!isUpdate && (!input.title || typeof input.title !== 'string' || input.title.trim().length === 0)) {
    errors.push({ field: "title", message: "Title is required and must not be empty" });
  } else if (input.title !== undefined) {
    if (typeof input.title !== 'string') {
      errors.push({ field: "title", message: "Title must be a string" });
    } else if (input.title.trim().length === 0) {
      errors.push({ field: "title", message: "Title must not be empty" });
    } else if (input.title.length > 500) {
      errors.push({ field: "title", message: "Title must not exceed 500 characters" });
    }
  }

  // Description validation
  if (input.description !== undefined && input.description !== null) {
    if (typeof input.description !== 'string') {
      errors.push({ field: "description", message: "Description must be a string" });
    } else if (input.description.length > 5000) {
      errors.push({ field: "description", message: "Description must not exceed 5000 characters" });
    }
  }

  // Priority validation
  if (input.priority !== undefined) {
    if (typeof input.priority !== 'number' || !Number.isInteger(input.priority)) {
      errors.push({ field: "priority", message: "Priority must be an integer" });
    } else if (input.priority < 0 || input.priority > 99) {
      errors.push({ field: "priority", message: "Priority must be between 0 and 99" });
    }
  }

  // Tags validation
  if (input.tags !== undefined && input.tags !== null) {
    if (!Array.isArray(input.tags)) {
      errors.push({ field: "tags", message: "Tags must be an array" });
    } else {
      if (input.tags.length > 100) {
        errors.push({ field: "tags", message: "Maximum 100 tags allowed" });
      }
      for (let i = 0; i < input.tags.length; i++) {
        if (typeof input.tags[i] !== 'string') {
          errors.push({ field: "tags", message: `Tag at index ${i} must be a string` });
        } else if (input.tags[i].trim().length === 0) {
          errors.push({ field: "tags", message: `Tag at index ${i} must not be empty` });
        } else if (input.tags[i].length > 64) {
          errors.push({ field: "tags", message: `Tag at index ${i} must not exceed 64 characters` });
        }
      }
    }
  }

  // Metadata validation
  if (input.metadata !== undefined && input.metadata !== null) {
    if (typeof input.metadata !== 'object' || Array.isArray(input.metadata)) {
      errors.push({ field: "metadata", message: "Metadata must be an object" });
    } else {
      // Check metadata size
      const metadataStr = JSON.stringify(input.metadata);
      if (metadataStr.length > 10240) { // 10KB limit
        errors.push({ field: "metadata", message: "Metadata must not exceed 10KB when serialized" });
      }
      // Check property count
      if (Object.keys(input.metadata).length > 100) {
        errors.push({ field: "metadata", message: "Metadata must not exceed 100 properties" });
      }
      // Check nesting depth
      function getDepth(obj) {
        if (typeof obj !== 'object' || obj === null) return 0;
        return 1 + Math.max(0, ...Object.values(obj).map(getDepth));
      }
      if (getDepth(input.metadata) > 10) {
        errors.push({ field: "metadata", message: "Metadata nesting depth must not exceed 10 levels" });
      }
    }
  }

  // Completed validation
  if (input.completed !== undefined && typeof input.completed !== 'boolean') {
    errors.push({ field: "completed", message: "Completed must be a boolean" });
  }

  // Archived validation
  if (input.archived !== undefined && typeof input.archived !== 'boolean') {
    errors.push({ field: "archived", message: "Archived must be a boolean" });
  }

  // Due date validation
  if (input.due_date !== undefined && input.due_date !== null) {
    if (typeof input.due_date !== 'string') {
      errors.push({ field: "due_date", message: "Due date must be an ISO 8601 string" });
    } else {
      const date = new Date(input.due_date);
      if (isNaN(date.getTime())) {
        errors.push({ field: "due_date", message: "Due date must be a valid ISO 8601 date-time" });
      }
    }
  }

  // Parent ID validation
  if (input.parent_id !== undefined && input.parent_id !== null) {
    if (typeof input.parent_id !== 'string') {
      errors.push({ field: "parent_id", message: "Parent ID must be a string (UUID)" });
    }
  }

  return errors;
}

// Build WHERE clause for filters
function buildWhereClause(filters) {
  const conditions = [];
  const params = {};

  if (filters.completed !== undefined) {
    conditions.push("completed = @completed");
    params.completed = filters.completed ? 1 : 0;
  }

  if (filters.archived !== undefined) {
    conditions.push("archived = @archived");
    params.archived = filters.archived ? 1 : 0;
  }

  if (filters.priority !== undefined) {
    conditions.push("priority = @priority");
    params.priority = filters.priority;
  }

  if (filters.parent_id !== undefined) {
    if (filters.parent_id === "null") {
      conditions.push("parent_id IS NULL");
    } else {
      conditions.push("parent_id = @parent_id");
      params.parent_id = filters.parent_id;
    }
  }

  if (filters.search) {
    conditions.push("(title LIKE @search OR description LIKE @search)");
    params.search = `%${filters.search}%`;
  }

  if (filters.due_before) {
    conditions.push("due_date < @due_before");
    params.due_before = filters.due_before;
  }

  if (filters.due_after) {
    conditions.push("due_date > @due_after");
    params.due_after = filters.due_after;
  }

  if (filters.overdue === true) {
    conditions.push("due_date IS NOT NULL");
    conditions.push("completed = 0");
    conditions.push("due_date < @now");
    params.now = nowISO();
  }

  return { conditions, params };
}

function filterByTags(tasks, tags) {
  if (!tags || tags.length === 0) return tasks;

  const filterTags = tags.map((t) => t.toLowerCase().trim());
  return tasks.filter((task) => {
    const taskTags = (task.tags || []).map((t) => t.toLowerCase().trim());
    return filterTags.every((ft) => taskTags.includes(ft));
  });
}

function getAllDescendantIds(userDb, parentId) {
  const descendants = [];
  const stmt = userDb.prepare("SELECT id FROM tasks WHERE parent_id = ?");
  const children = stmt.all(parentId);

  for (const child of children) {
    descendants.push(child.id);
    descendants.push(...getAllDescendantIds(userDb, child.id));
  }

  return descendants;
}

// Idempotency middleware
function idempotencyMiddleware(req, res, next) {
  const idempotencyKey = req.headers['idempotency-key'];

  // If no idempotency key provided, skip middleware
  if (!idempotencyKey) {
    return next();
  }

  // Validate key length (1-200 characters per spec)
  if (idempotencyKey.length < 1 || idempotencyKey.length > 200) {
    return res.status(400).json({
      code: "BAD_REQUEST",
      message: "Idempotency-Key header must be between 1 and 200 characters"
    });
  }

  // Generate request hash (for matching identical requests with same key)
  const requestHash = crypto.createHash('sha256')
    .update(JSON.stringify(req.body))
    .digest('hex');

  // Check for existing idempotency key
  const existingStmt = db.prepare(`
    SELECT response_status, response_body, request_hash, created_at, expires_at
    FROM idempotency_keys
    WHERE key = ? AND user_id = ? AND endpoint = ?
  `);

  const endpoint = req.path;
  const existing = existingStmt.get(idempotencyKey, req.user.id, endpoint);

  if (existing) {
    // Check if expired (24 hour TTL)
    const expiresAt = new Date(existing.expires_at);
    if (expiresAt < new Date()) {
      // Expired, delete and allow new request
      db.prepare("DELETE FROM idempotency_keys WHERE key = ? AND user_id = ?")
        .run(idempotencyKey, req.user.id);
      return next();
    }

    // Check if request body matches
    if (existing.request_hash !== requestHash) {
      return res.status(422).json({
        code: "VALIDATION_ERROR",
        message: "Idempotency key already used with different request body"
      });
    }

    // Return cached response
    const cachedResponse = JSON.parse(existing.response_body);
    return res.status(existing.response_status).json(cachedResponse);
  }

  // Store original send function
  const originalJson = res.json.bind(res);

  // Override json function to cache response
  res.json = function(body) {
    // Only cache successful responses (2xx status codes)
    if (res.statusCode >= 200 && res.statusCode < 300) {
      const now = nowISO();
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(); // 24 hours

      try {
        db.prepare(`
          INSERT INTO idempotency_keys (key, user_id, endpoint, request_hash, response_status, response_body, created_at, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          idempotencyKey,
          req.user.id,
          endpoint,
          requestHash,
          res.statusCode,
          JSON.stringify(body),
          now,
          expiresAt
        );
      } catch (error) {
        // If caching fails, log but don't fail the request
        console.error("Failed to cache idempotency key:", error.message);
      }
    }

    return originalJson(body);
  };

  next();
}

// OAuth Routes

// Apply rate limiting to auth endpoints
app.use("/auth/v1/oauth", authLimiter);
app.use("/auth/v1/api-keys", authLimiter);

// Google OAuth
if (GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET) {
  app.get(
    "/auth/v1/oauth/google/login",
    passport.authenticate("google", { scope: ["profile", "email"], session: false })
  );

  app.get(
    "/auth/v1/oauth/google/callback",
    passport.authenticate("google", { session: false }),
    (req, res) => {
      try {
        // Initialize user's database
        getUserDatabase(req.user.id);

        // Generate JWT tokens
        const accessToken = generateAccessToken(req.user.id);
        const refreshToken = generateRefreshToken(req.user.id);

        // Set httpOnly cookies
        res.cookie("session_token", accessToken, {
          httpOnly: true,
          secure: process.env.NODE_ENV === "production",
          sameSite: "lax",
          maxAge: 15 * 60 * 1000, // 15 minutes
        });

        res.cookie("refresh_token", refreshToken, {
          httpOnly: true,
          secure: process.env.NODE_ENV === "production",
          sameSite: "lax",
          maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
        });

        // Redirect to configured post-login URL
        res.redirect(POST_LOGIN_REDIRECT_URL);
      } catch (error) {
        console.error("OAuth callback error:", error);
        res.status(500).json({ code: "SERVER_ERROR", message: "Authentication failed" });
      }
    }
  );
}

// GitHub OAuth
if (GITHUB_CLIENT_ID && GITHUB_CLIENT_SECRET) {
  app.get(
    "/auth/v1/oauth/github/login",
    passport.authenticate("github", { scope: ["user:email"], session: false })
  );

  app.get(
    "/auth/v1/oauth/github/callback",
    passport.authenticate("github", { session: false }),
    (req, res) => {
      try {
        // Initialize user's database
        getUserDatabase(req.user.id);

        // Generate JWT tokens
        const accessToken = generateAccessToken(req.user.id);
        const refreshToken = generateRefreshToken(req.user.id);

        // Set httpOnly cookies
        res.cookie("session_token", accessToken, {
          httpOnly: true,
          secure: process.env.NODE_ENV === "production",
          sameSite: "lax",
          maxAge: 15 * 60 * 1000, // 15 minutes
        });

        res.cookie("refresh_token", refreshToken, {
          httpOnly: true,
          secure: process.env.NODE_ENV === "production",
          sameSite: "lax",
          maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
        });

        // Redirect to configured post-login URL
        res.redirect(POST_LOGIN_REDIRECT_URL);
      } catch (error) {
        console.error("OAuth callback error:", error);
        res.status(500).json({ code: "SERVER_ERROR", message: "Authentication failed" });
      }
    }
  );
}

// Auth endpoints

// Get current user
app.get("/auth/v1/me", authMiddleware, (req, res) => {
  try {
    const user = db
      .prepare("SELECT id, email, name, avatar_url, created_at FROM users WHERE id = ?")
      .get(req.user.id);

    if (!user) {
      return res.status(404).json({ code: "NOT_FOUND", message: "User not found" });
    }

    res.json(user);
  } catch (error) {
    console.error("Error getting user:", error);
    res.status(500).json({ code: "SERVER_ERROR", message: "Internal server error" });
  }
});

// Logout (revoke tokens)
app.post("/auth/v1/logout", authMiddleware, (req, res) => {
  try {
    if (req.tokenType === "session") {
      // Decode the JWT to get the jti
      const token = req.cookies.session_token;
      const decoded = jwt.verify(token, JWT_SECRET);

      // Revoke the access token
      db.prepare("UPDATE auth_tokens SET revoked = 1 WHERE jti = ?").run(decoded.jti);

      // Also revoke the refresh token if present
      if (req.cookies.refresh_token) {
        const refreshDecoded = jwt.verify(req.cookies.refresh_token, JWT_SECRET);
        db.prepare("UPDATE auth_tokens SET revoked = 1 WHERE jti = ?").run(refreshDecoded.jti);
      }

      // Clear cookies
      res.clearCookie("session_token");
      res.clearCookie("refresh_token");
    }

    res.json({ message: "Logged out successfully" });
  } catch (error) {
    console.error("Error logging out:", error);
    res.status(500).json({ code: "SERVER_ERROR", message: "Internal server error" });
  }
});

// Refresh access token
app.post("/auth/v1/refresh", authLimiter, (req, res) => {
  try {
    const refreshToken = req.cookies.refresh_token || req.body.refresh_token;

    if (!refreshToken) {
      return res.status(401).json({
        code: "UNAUTHORIZED",
        message: "Refresh token required",
      });
    }

    // Verify refresh token
    const decoded = jwt.verify(refreshToken, JWT_SECRET);

    if (decoded.type !== "refresh") {
      return res.status(401).json({
        code: "UNAUTHORIZED",
        message: "Invalid token type",
      });
    }

    // Check if token is revoked
    const tokenRecord = db
      .prepare("SELECT * FROM auth_tokens WHERE jti = ? AND revoked = 0")
      .get(decoded.jti);

    if (!tokenRecord) {
      return res.status(401).json({
        code: "UNAUTHORIZED",
        message: "Token invalid or revoked",
      });
    }

    // Generate new access token
    const newAccessToken = generateAccessToken(decoded.sub);

    // If using cookies, set the new access token
    if (req.cookies.refresh_token) {
      res.cookie("session_token", newAccessToken, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 15 * 60 * 1000,
      });
      res.json({ message: "Token refreshed" });
    } else {
      // If using bearer tokens, return the new token
      res.json({ access_token: newAccessToken, token_type: "Bearer", expires_in: 900 });
    }
  } catch (error) {
    res.status(401).json({
      code: "UNAUTHORIZED",
      message: "Invalid or expired refresh token",
    });
  }
});

// API Key Management

// List user's API keys
app.get("/auth/v1/api-keys", authMiddleware, (req, res) => {
  try {
    const keys = db.prepare(`
      SELECT jti, device_name, created_at, last_used_at
      FROM auth_tokens
      WHERE user_id = ? AND token_type = 'api_key' AND revoked = 0
      ORDER BY created_at DESC
    `).all(req.user.id);

    res.json({ api_keys: keys });
  } catch (error) {
    console.error("Error listing API keys:", error);
    res.status(500).json({ code: "SERVER_ERROR", message: "Internal server error" });
  }
});

// Generate new API key
app.post("/auth/v1/api-keys", authMiddleware, async (req, res) => {
  try {
    const { name } = req.body;

    if (!name || name.trim().length === 0) {
      return res.status(422).json({
        code: "VALIDATION_ERROR",
        message: "API key name is required"
      });
    }

    // Generate random API key
    const token = crypto.randomBytes(32).toString("base64url");
    const now = nowISO();

    // Extract prefix (first 12 chars) for indexed lookup
    const tokenPrefix = token.substring(0, 12);

    // Hash the token before storing (bcrypt with 10 rounds)
    const hashedToken = await bcrypt.hash(token, 10);

    // Generate a unique ID for the key
    const jti = generateUUID();

    db.prepare(`
      INSERT INTO auth_tokens (jti, user_id, token_type, auth_method, created_at, device_name, access_token, token_prefix)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(jti, req.user.id, "api_key", "bearer", now, name.trim(), hashedToken, tokenPrefix);

    res.status(201).json({
      token,
      jti,
      name: name.trim(),
      created_at: now,
      message: "API key created successfully. Save it securely - it cannot be retrieved later!"
    });
  } catch (error) {
    console.error("Error creating API key:", error);
    res.status(500).json({ code: "SERVER_ERROR", message: "Internal server error" });
  }
});

// Revoke API key
app.delete("/auth/v1/api-keys/:jti", authMiddleware, (req, res) => {
  try {
    const result = db.prepare(`
      UPDATE auth_tokens
      SET revoked = 1
      WHERE jti = ? AND user_id = ? AND token_type = 'api_key'
    `).run(req.params.jti, req.user.id);

    if (result.changes === 0) {
      return res.status(404).json({
        code: "NOT_FOUND",
        message: "API key not found"
      });
    }

    res.json({ message: "API key revoked successfully" });
  } catch (error) {
    console.error("Error revoking API key:", error);
    res.status(500).json({ code: "SERVER_ERROR", message: "Internal server error" });
  }
});

// Routes

// GET /tasks - List and filter tasks
app.get("/task/v1/tasks", async (req, res) => {
  try {
    // Parse query parameters
    const filters = {
      completed:
        req.query.completed === "true"
          ? true
          : req.query.completed === "false"
            ? false
            : undefined,
      archived:
        req.query.archived === "true"
          ? true
          : req.query.archived === "false"
            ? false
            : undefined,
      priority: req.query.priority ? parseInt(req.query.priority) : undefined,
      tags: req.query.tag
        ? Array.isArray(req.query.tag)
          ? req.query.tag
          : [req.query.tag]
        : undefined,
      parent_id:
        req.query.parent_id !== undefined ? req.query.parent_id : "null",
      search: req.query.search,
      due_before: req.query.due_before,
      due_after: req.query.due_after,
      overdue: req.query.overdue === "true" ? true : undefined,
    };

    const sort_by = req.query.sort_by || "created_at";
    const order = req.query.order || "desc";
    const limit = Math.min(parseInt(req.query.limit) || 100, 1000);
    const offset = parseInt(req.query.offset) || 0;

    // Build WHERE clause
    const { conditions, params } = buildWhereClause(filters);
    const whereClause =
      conditions.length > 0 ? "WHERE " + conditions.join(" AND ") : "";

    // Count total
    const countStmt = req.userDb.prepare(
      `SELECT COUNT(*) as count FROM tasks ${whereClause}`,
    );
    let total = countStmt.get(params).count;

    // Get data with sorting and pagination
    const validSortColumns = [
      "created_at",
      "updated_at",
      "title",
      "priority",
      "due_date",
      "completed",
    ];
    const sortColumn = validSortColumns.includes(sort_by)
      ? sort_by
      : "created_at";
    const sortOrder = order === "asc" ? "ASC" : "DESC";

    const query = `
      SELECT * FROM tasks
      ${whereClause}
      ORDER BY ${sortColumn} ${sortOrder}, created_at DESC
      LIMIT @limit OFFSET @offset
    `;

    const stmt = req.userDb.prepare(query);
    const rows = stmt.all({ ...params, limit, offset });
    let data = rows.map(taskFromRow);

    // Apply tag filtering (post-query because tags are stored as JSON)
    if (filters.tags && filters.tags.length > 0) {
      data = filterByTags(data, filters.tags);
      total = data.length; // Recalculate total after tag filtering
    }

    // Generate ETag for the list
    const responseData = { data, total, limit, offset };
    const etag = generateETag(responseData);
    res.set('ETag', etag);

    // Check If-None-Match for caching
    if (req.headers['if-none-match'] === etag) {
      return res.status(304).end();
    }

    res.json(responseData);
  } catch (error) {
    console.error("Error listing tasks:", error);
    res.status(500).json({ code: "SERVER_ERROR", message: "Internal server error" });
  }
});

// POST /tasks - Create a new task
app.post("/task/v1/tasks", idempotencyMiddleware, async (req, res) => {
  try {
    const input = req.body;

    // Validate input
    const validationErrors = validateTaskInput(input, false);
    if (validationErrors.length > 0) {
      return res.status(422).json({
        code: "VALIDATION_ERROR",
        message: "Validation errors in request body",
        field_errors: validationErrors,
      });
    }

    const now = nowISO();
    const id = generateUUID();

    const stmt = req.userDb.prepare(`
      INSERT INTO tasks (id, title, description, completed, archived, priority, due_date, tags, metadata, parent_id, completion_date, created_at, updated_at)
      VALUES (@id, @title, @description, @completed, @archived, @priority, @due_date, @tags, @metadata, @parent_id, @completion_date, @created_at, @updated_at)
    `);

    stmt.run({
      id,
      title: input.title,
      description: input.description || null,
      completed: input.completed ? 1 : 0,
      archived: input.archived ? 1 : 0,
      priority: input.priority !== undefined ? input.priority : 0,
      due_date: input.due_date || null,
      tags: JSON.stringify(input.tags || []),
      metadata: JSON.stringify(input.metadata || {}),
      parent_id: input.parent_id || null,
      completion_date: input.completed ? now : null,
      created_at: now,
      updated_at: now,
    });

    const getStmt = req.userDb.prepare("SELECT * FROM tasks WHERE id = ?");
    const task = taskFromRow(getStmt.get(id));

    res.status(201).header("Location", `/task/v1/tasks/${task.id}`).json(task);
  } catch (error) {
    console.error("Error creating task:", error);
    res.status(500).json({ code: "SERVER_ERROR", message: "Internal server error" });
  }
});

// GET /tasks/export - Export all tasks
app.get("/task/v1/tasks/export", async (req, res) => {
  try {
    // Get all tasks ordered to ensure parents come before children
    // We'll use a recursive approach to maintain hierarchy
    const allTasks = [];
    const processed = new Set();

    function getTasksRecursive(parentId) {
      const stmt = req.userDb.prepare(
        parentId === null
          ? "SELECT * FROM tasks WHERE parent_id IS NULL ORDER BY created_at"
          : "SELECT * FROM tasks WHERE parent_id = ? ORDER BY created_at"
      );
      const rows = parentId === null ? stmt.all() : stmt.all(parentId);

      for (const row of rows) {
        if (!processed.has(row.id)) {
          processed.add(row.id);
          allTasks.push(taskFromRow(row));
          // Recursively get children
          getTasksRecursive(row.id);
        }
      }
    }

    // Start with root-level tasks
    getTasksRecursive(null);

    // Check Accept header for format preference
    const acceptHeader = req.headers.accept || '';
    const wantsNdjson = acceptHeader.includes('application/x-ndjson');

    if (wantsNdjson) {
      // Send as newline-delimited JSON
      res.setHeader('Content-Type', 'application/x-ndjson');
      const ndjson = allTasks.map(task => JSON.stringify(task)).join('\n');
      res.send(ndjson);
    } else {
      // Send as JSON array (default)
      res.json(allTasks);
    }
  } catch (error) {
    console.error("Error exporting tasks:", error);
    res.status(500).json({ code: "SERVER_ERROR", message: "Internal server error" });
  }
});

// POST /tasks/import - Import tasks in bulk
app.post("/task/v1/tasks/import", idempotencyMiddleware, async (req, res) => {
  try {
    const tasks = req.body;

    // Parse query parameters
    const validateOnly = req.query.validate_only === 'true';
    const onConflict = req.query.on_conflict || 'fail'; // fail, skip, upsert

    // Validate on_conflict parameter
    if (!['fail', 'skip', 'upsert'].includes(onConflict)) {
      return res.status(400).json({
        code: "BAD_REQUEST",
        message: "on_conflict must be one of: fail, skip, upsert"
      });
    }

    // Validate input
    if (!Array.isArray(tasks)) {
      return res.status(400).json({
        code: "BAD_REQUEST",
        message: "Request body must be an array of tasks"
      });
    }

    if (tasks.length === 0) {
      if (validateOnly) {
        return res.status(200).json({
          valid: true,
          message: "Validation successful (empty array)",
          imported_count: 0
        });
      }
      return res.status(201).json({ imported_count: 0 });
    }

    // Validate each task has required fields
    const validationErrors = [];
    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i];
      const errors = [];

      if (!task.id) errors.push("id is required");
      if (!task.title || task.title.trim().length === 0) errors.push("title is required");
      if (task.priority !== undefined && (task.priority < 0 || task.priority > 99)) {
        errors.push("priority must be between 0 and 99");
      }

      if (errors.length > 0) {
        validationErrors.push({
          index: i,
          id: task.id || 'unknown',
          errors
        });
      }
    }

    if (validationErrors.length > 0) {
      return res.status(422).json({
        code: "VALIDATION_ERROR",
        message: "Validation errors found in task items",
        validation_errors: validationErrors
      });
    }

    // Check for existing IDs
    const existingIds = [];
    const checkStmt = req.userDb.prepare("SELECT id FROM tasks WHERE id = ?");

    for (const task of tasks) {
      if (checkStmt.get(task.id)) {
        existingIds.push(task.id);
      }
    }

    // Handle conflicts based on on_conflict strategy
    if (existingIds.length > 0) {
      if (onConflict === 'fail') {
        return res.status(409).json({
          code: "CONFLICT",
          message: "One or more task IDs already exist",
          conflicting_ids: existingIds
        });
      }
    }

    // Topological sort: order tasks so parents come before children
    const taskMap = new Map(tasks.map(t => [t.id, t]));
    const sorted = [];
    const visited = new Set();
    const visiting = new Set();

    function visit(taskId) {
      if (visited.has(taskId)) return;
      if (visiting.has(taskId)) {
        throw new Error("Circular dependency detected in parent_id relationships");
      }

      const task = taskMap.get(taskId);
      if (!task) return; // Parent not in import set, that's ok

      visiting.add(taskId);

      // Visit parent first if it exists in the import set
      if (task.parent_id && taskMap.has(task.parent_id)) {
        visit(task.parent_id);
      }

      visiting.delete(taskId);
      visited.add(taskId);
      sorted.push(task);
    }

    // Visit all tasks
    for (const task of tasks) {
      visit(task.id);
    }

    // If validate_only, return success without writing
    if (validateOnly) {
      return res.status(200).json({
        valid: true,
        message: "Validation successful",
        would_import: sorted.length,
        conflicting_ids: existingIds.length > 0 ? existingIds : undefined
      });
    }

    // Filter out tasks based on conflict strategy
    let tasksToProcess = sorted;
    if (onConflict === 'skip') {
      const existingIdSet = new Set(existingIds);
      tasksToProcess = sorted.filter(t => !existingIdSet.has(t.id));
    }

    // Prepare statements
    const insertStmt = req.userDb.prepare(`
      INSERT INTO tasks (id, title, description, completed, archived, priority, due_date, tags, metadata, parent_id, completion_date, created_at, updated_at)
      VALUES (@id, @title, @description, @completed, @archived, @priority, @due_date, @tags, @metadata, @parent_id, @completion_date, @created_at, @updated_at)
    `);

    const updateStmt = req.userDb.prepare(`
      UPDATE tasks
      SET title = @title, description = @description, completed = @completed, archived = @archived,
          priority = @priority, due_date = @due_date, tags = @tags, metadata = @metadata,
          parent_id = @parent_id, completion_date = @completion_date, updated_at = @updated_at
      WHERE id = @id
    `);

    // Use a transaction for atomic import
    const importTransaction = req.userDb.transaction((tasksToImport) => {
      let insertedCount = 0;
      let updatedCount = 0;

      for (const task of tasksToImport) {
        const params = {
          id: task.id,
          title: task.title,
          description: task.description || null,
          completed: task.completed ? 1 : 0,
          archived: task.archived ? 1 : 0,
          priority: task.priority !== undefined ? task.priority : 0,
          due_date: task.due_date || null,
          tags: JSON.stringify(task.tags || []),
          metadata: JSON.stringify(task.metadata || {}),
          parent_id: task.parent_id || null,
          completion_date: task.completion_date || null,
          created_at: task.created_at || nowISO(),
          updated_at: task.updated_at || nowISO()
        };

        if (onConflict === 'upsert' && existingIds.includes(task.id)) {
          updateStmt.run(params);
          updatedCount++;
        } else {
          insertStmt.run(params);
          insertedCount++;
        }
      }

      return { insertedCount, updatedCount };
    });

    // Execute the transaction
    const result = importTransaction(tasksToProcess);

    const response = {
      imported_count: result.insertedCount + result.updatedCount,
      inserted: result.insertedCount,
      updated: result.updatedCount
    };

    if (onConflict === 'skip' && existingIds.length > 0) {
      response.skipped = existingIds.length;
      response.skipped_ids = existingIds;
    }

    res.status(201).json(response);
  } catch (error) {
    if (error.message.includes("Circular dependency")) {
      return res.status(422).json({
        code: "VALIDATION_ERROR",
        message: error.message
      });
    }
    console.error("Error importing tasks:", error);
    res.status(500).json({ code: "SERVER_ERROR", message: "Internal server error" });
  }
});

// GET /tasks/:id - Get a task by ID
app.get("/task/v1/tasks/:id", async (req, res) => {
  try {
    const stmt = req.userDb.prepare("SELECT * FROM tasks WHERE id = ?");
    const task = taskFromRow(stmt.get(req.params.id));

    if (!task) {
      return res
        .status(404)
        .json({ code: "NOT_FOUND", message: "Task not found" });
    }

    // Generate and set ETag header
    const etag = generateETag(task);
    res.set('ETag', etag);

    // Check If-None-Match header for caching
    if (req.headers['if-none-match'] === etag) {
      return res.status(304).end();
    }

    res.json(task);
  } catch (error) {
    console.error("Error getting task:", error);
    res.status(500).json({ code: "SERVER_ERROR", message: "Internal server error" });
  }
});

// PATCH /tasks/:id - Update a task
app.patch("/task/v1/tasks/:id", async (req, res) => {
  try {
    const getStmt = req.userDb.prepare("SELECT * FROM tasks WHERE id = ?");
    const row = getStmt.get(req.params.id);

    if (!row) {
      return res
        .status(404)
        .json({ code: "NOT_FOUND", message: "Task not found" });
    }

    // Handle conditional updates
    if (req.headers["if-unmodified-since"]) {
      const ifUnmodifiedSince = new Date(req.headers["if-unmodified-since"]);
      const updatedAt = new Date(row.updated_at);
      if (updatedAt > ifUnmodifiedSince) {
        return res.status(412).json({
          code: "PRECONDITION_FAILED",
          message: "Resource has been modified",
        });
      }
    }

    // Handle If-Match with ETag
    if (req.headers["if-match"]) {
      const currentTask = taskFromRow(row);
      const currentETag = generateETag(currentTask);
      if (req.headers["if-match"] !== currentETag) {
        return res.status(412).json({
          code: "PRECONDITION_FAILED",
          message: "ETag mismatch, resource has been modified",
        });
      }
    }

    const update = req.body;

    // Validate input
    const validationErrors = validateTaskInput(update, true);
    if (validationErrors.length > 0) {
      return res.status(422).json({
        code: "VALIDATION_ERROR",
        message: "Validation errors in request body",
        field_errors: validationErrors,
      });
    }

    const now = nowISO();
    const wasCompleted = Boolean(row.completed);

    // Build update fields
    const updates = {};
    updates.updated_at = now;

    if (update.title !== undefined) updates.title = update.title;
    if (update.description !== undefined)
      updates.description = update.description;
    if (update.archived !== undefined)
      updates.archived = update.archived ? 1 : 0;
    if (update.priority !== undefined) updates.priority = update.priority;
    if (update.due_date !== undefined) updates.due_date = update.due_date;
    if (update.tags !== undefined) updates.tags = JSON.stringify(update.tags);
    if (update.metadata !== undefined)
      updates.metadata = JSON.stringify(update.metadata);
    if (update.parent_id !== undefined) updates.parent_id = update.parent_id;

    if (update.completed !== undefined) {
      updates.completed = update.completed ? 1 : 0;
      // Handle completion_date
      if (update.completed && !wasCompleted) {
        updates.completion_date = now;
      } else if (!update.completed && wasCompleted) {
        updates.completion_date = null;
      }
    }

    // Build UPDATE query
    const setClause = Object.keys(updates)
      .map((key) => `${key} = @${key}`)
      .join(", ");
    const updateStmt = req.userDb.prepare(
      `UPDATE tasks SET ${setClause} WHERE id = @id`,
    );
    updateStmt.run({ ...updates, id: req.params.id });

    const task = taskFromRow(getStmt.get(req.params.id));

    // Generate and set ETag header for updated resource
    const etag = generateETag(task);
    res.set('ETag', etag);

    res.json(task);
  } catch (error) {
    console.error("Error updating task:", error);
    res.status(500).json({ code: "SERVER_ERROR", message: "Internal server error" });
  }
});

// DELETE /tasks/:id - Delete a task (with cascading delete)
app.delete("/task/v1/tasks/:id", async (req, res) => {
  try {
    const checkStmt = req.userDb.prepare("SELECT id FROM tasks WHERE id = ?");
    const exists = checkStmt.get(req.params.id);

    if (!exists) {
      return res
        .status(404)
        .json({ code: "NOT_FOUND", message: "Task not found" });
    }

    // Get all descendant IDs for cascading delete
    const descendantIds = getAllDescendantIds(req.userDb, req.params.id);
    const idsToDelete = [req.params.id, ...descendantIds];

    // Delete all tasks
    const placeholders = idsToDelete.map(() => "?").join(",");
    const deleteStmt = req.userDb.prepare(
      `DELETE FROM tasks WHERE id IN (${placeholders})`,
    );
    deleteStmt.run(...idsToDelete);

    res.status(204).send();
  } catch (error) {
    console.error("Error deleting task:", error);
    res.status(500).json({ code: "SERVER_ERROR", message: "Internal server error" });
  }
});

// Health check endpoint
app.get("/health", (req, res) => {
  try {
    // Test shared database connectivity
    const dbCheck = db.prepare("SELECT 1 as ok").get();

    // Test user database connections (sample active ones)
    const activeConnections = userDatabases.size;

    res.json({
      status: "ok",
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      environment: process.env.NODE_ENV || "development",
      database: {
        shared: dbCheck.ok === 1 ? "connected" : "error",
        active_user_connections: activeConnections
      }
    });
  } catch (error) {
    res.status(503).json({
      status: "error",
      timestamp: new Date().toISOString(),
      message: "Database connectivity issue",
      error: error.message
    });
  }
});

// Start server
const server = app.listen(PORT, () => {
  console.log(`\n✅ Task API server running`);
  console.log(`   Port: ${PORT}`);
  console.log(`   Environment: ${process.env.NODE_ENV || "development"}`);
  console.log(`   Base URL: http://localhost:${PORT}/task/v1`);
  console.log(`   Health check: http://localhost:${PORT}/health`);
  if (GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET) {
    console.log(`   ✓ Google OAuth enabled`);
  }
  if (GITHUB_CLIENT_ID && GITHUB_CLIENT_SECRET) {
    console.log(`   ✓ GitHub OAuth enabled`);
  }
  console.log();
});

// Graceful shutdown handler
const gracefulShutdown = (signal) => {
  console.log(`\n${signal} received. Starting graceful shutdown...`);

  server.close(() => {
    console.log("HTTP server closed");

    // Close all user database connections
    for (const [userId, entry] of userDatabases.entries()) {
      try {
        entry.db.close();
        console.log(`Closed database for user: ${userId}`);
      } catch (error) {
        console.error(`Error closing database for user ${userId}:`, error);
      }
    }

    // Close shared database
    try {
      db.close();
      console.log("Closed shared database");
    } catch (error) {
      console.error("Error closing shared database:", error);
    }

    console.log("Graceful shutdown complete");
    process.exit(0);
  });

  // Force shutdown after 10 seconds
  setTimeout(() => {
    console.error("Forcing shutdown after timeout");
    process.exit(1);
  }, 10000);
};

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

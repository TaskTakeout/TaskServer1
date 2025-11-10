#!/usr/bin/env node

/**
 * Auth Management CLI
 *
 * Command-line utility for managing users, OAuth accounts, and API keys
 *
 * Usage:
 *   node scripts/auth.js <command> [args]
 *
 * Commands:
 *   list-users                    - List all users
 *   list-api-keys <email>         - List API keys for a user
 *   create-api-key <email> <name> - Create an API key for a user
 *   revoke-api-key <jti>          - Revoke an API key by its ID
 *   user-info <email>             - Show detailed user information
 */

require('dotenv').config();
const Database = require('better-sqlite3');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcrypt');

const DB_DIR = process.env.DB_DIR || './data';
const dbPath = path.join(DB_DIR, 'shared.db');

// Check if database exists
const fs = require('fs');
if (!fs.existsSync(dbPath)) {
  console.error('❌ Error: Database not found at', dbPath);
  console.error('Make sure the server has been started at least once to create the database.');
  process.exit(1);
}

const db = new Database(dbPath);

// Helper functions
function generateUUID() {
  return crypto.randomUUID();
}

function nowISO() {
  return new Date().toISOString();
}

// Commands
function listUsers() {
  console.log('\n📋 All Users\n');

  const users = db.prepare(`
    SELECT u.*, COUNT(DISTINCT at.jti) as api_key_count
    FROM users u
    LEFT JOIN auth_tokens at ON u.id = at.user_id AND at.token_type = 'api_key' AND at.revoked = 0
    GROUP BY u.id
    ORDER BY u.created_at DESC
  `).all();

  if (users.length === 0) {
    console.log('No users found.');
    return;
  }

  users.forEach((user, index) => {
    console.log(`${index + 1}. ${user.name || 'Unknown'} <${user.email}>`);
    console.log(`   ID: ${user.id}`);
    console.log(`   API Keys: ${user.api_key_count}`);
    console.log(`   Created: ${user.created_at}`);
    console.log();
  });
}

function listApiKeys(email) {
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);

  if (!user) {
    console.error(`❌ User not found: ${email}`);
    process.exit(1);
  }

  console.log(`\n🔑 API Keys for ${user.name} <${email}>\n`);

  const keys = db.prepare(`
    SELECT jti, device_name, created_at, last_used_at, expires_at
    FROM auth_tokens
    WHERE user_id = ? AND token_type = 'api_key' AND revoked = 0
    ORDER BY created_at DESC
  `).all(user.id);

  if (keys.length === 0) {
    console.log('No API keys found for this user.');
    return;
  }

  keys.forEach((key, index) => {
    console.log(`${index + 1}. ${key.device_name || 'Unnamed'}`);
    console.log(`   ID (jti): ${key.jti}`);
    console.log(`   Created: ${key.created_at}`);
    console.log(`   Last used: ${key.last_used_at || 'Never'}`);
    if (key.expires_at) {
      console.log(`   Expires: ${key.expires_at}`);
    }
    console.log();
  });
}

async function createApiKey(email, name) {
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);

  if (!user) {
    console.error(`❌ User not found: ${email}`);
    console.error('Available users:');
    listUsers();
    process.exit(1);
  }

  // Generate random API key
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenPrefix = token.substring(0, 12);
  const hashedToken = await bcrypt.hash(token, 10);
  const jti = generateUUID();
  const now = nowISO();

  db.prepare(`
    INSERT INTO auth_tokens (jti, user_id, token_type, auth_method, created_at, device_name, access_token, token_prefix)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(jti, user.id, 'api_key', 'bearer', now, name, hashedToken, tokenPrefix);

  console.log('\n✅ API Key created successfully!\n');
  console.log(`User: ${user.name} <${email}>`);
  console.log(`Name: ${name}`);
  console.log(`ID (jti): ${jti}`);
  console.log(`Created: ${now}\n`);
  console.log('🔐 Your API Key (save this - it won\'t be shown again):');
  console.log(`\n${token}\n`);
  console.log('Usage:');
  console.log(`  curl -H "Authorization: Bearer ${token}" http://localhost:3003/task/v1/tasks\n`);
}

function revokeApiKey(jti) {
  const key = db.prepare('SELECT * FROM auth_tokens WHERE jti = ? AND token_type = \'api_key\'').get(jti);

  if (!key) {
    console.error(`❌ API key not found: ${jti}`);
    process.exit(1);
  }

  db.prepare('UPDATE auth_tokens SET revoked = 1 WHERE jti = ?').run(jti);

  console.log(`\n✅ API key revoked successfully: ${jti}`);
  console.log(`   Name: ${key.device_name || 'Unnamed'}\n`);
}

function userInfo(email) {
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);

  if (!user) {
    console.error(`❌ User not found: ${email}`);
    process.exit(1);
  }

  console.log('\n👤 User Information\n');
  console.log(`Name: ${user.name}`);
  console.log(`Email: ${user.email}`);
  console.log(`ID: ${user.id}`);
  console.log(`Created: ${user.created_at}`);
  console.log(`Updated: ${user.updated_at}`);

  // OAuth accounts
  const oauthAccounts = db.prepare(`
    SELECT provider, provider_user_id, created_at
    FROM oauth_accounts
    WHERE user_id = ?
  `).all(user.id);

  console.log(`\nOAuth Accounts: ${oauthAccounts.length}`);
  oauthAccounts.forEach(account => {
    console.log(`  - ${account.provider} (ID: ${account.provider_user_id})`);
  });

  // API keys
  const apiKeys = db.prepare(`
    SELECT COUNT(*) as count
    FROM auth_tokens
    WHERE user_id = ? AND token_type = 'api_key' AND revoked = 0
  `).get(user.id);

  console.log(`\nActive API Keys: ${apiKeys.count}`);

  // Database file
  const userDbPath = path.join(DB_DIR, `${user.id}.db`);
  if (fs.existsSync(userDbPath)) {
    const stats = fs.statSync(userDbPath);
    const sizeKB = (stats.size / 1024).toFixed(2);
    console.log(`\nDatabase: ${userDbPath}`);
    console.log(`Size: ${sizeKB} KB`);

    // Count tasks in user database
    try {
      const userDb = new Database(userDbPath, { readonly: true });
      const taskCount = userDb.prepare('SELECT COUNT(*) as count FROM tasks').get();
      userDb.close();
      console.log(`Tasks: ${taskCount.count}`);
    } catch (error) {
      console.log(`Tasks: Error reading (${error.message})`);
    }
  } else {
    console.log(`\nDatabase: Not yet created`);
  }

  console.log();
}

// Main CLI
const command = process.argv[2];
const args = process.argv.slice(3);

if (!command) {
  console.log('\n🔐 Auth Management CLI\n');
  console.log('Usage: node scripts/auth.js <command> [args]\n');
  console.log('Commands:');
  console.log('  list-users                    - List all users');
  console.log('  list-api-keys <email>         - List API keys for a user');
  console.log('  create-api-key <email> <name> - Create an API key for a user');
  console.log('  revoke-api-key <jti>          - Revoke an API key by its ID');
  console.log('  user-info <email>             - Show detailed user information');
  console.log();
  process.exit(0);
}

(async () => {
  try {
    switch (command) {
      case 'list-users':
        listUsers();
        break;

      case 'list-api-keys':
        if (args.length < 1) {
          console.error('Usage: node scripts/auth.js list-api-keys <email>');
          process.exit(1);
        }
        listApiKeys(args[0]);
        break;

      case 'create-api-key':
        if (args.length < 2) {
          console.error('Usage: node scripts/auth.js create-api-key <email> <name>');
          process.exit(1);
        }
        await createApiKey(args[0], args[1]);
        break;

      case 'revoke-api-key':
        if (args.length < 1) {
          console.error('Usage: node scripts/auth.js revoke-api-key <jti>');
          process.exit(1);
        }
        revokeApiKey(args[0]);
        break;

      case 'user-info':
        if (args.length < 1) {
          console.error('Usage: node scripts/auth.js user-info <email>');
          process.exit(1);
        }
        userInfo(args[0]);
        break;

      default:
        console.error(`❌ Unknown command: ${command}`);
        console.error('Run without arguments to see available commands.');
        process.exit(1);
    }

    db.close();
  } catch (error) {
    console.error('\n❌ Error:', error.message);
    db.close();
    process.exit(1);
  }
})();

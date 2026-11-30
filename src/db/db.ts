import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import bcrypt from 'bcryptjs';

const dataDir = path.join(process.cwd(), 'data');
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const dbPath = path.join(dataDir, 'app.db');
console.log('dbPath is:', dbPath);
const db = new Database(dbPath);

// Enable WAL mode for better concurrency
db.pragma('journal_mode = WAL');

// Initialize schema
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    role TEXT DEFAULT 'user',
    xhs_homepage_url TEXT,
    bound_worker_id TEXT
  );
  
  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    type TEXT NOT NULL DEFAULT 'image', -- 'image' or 'video'
    data TEXT NOT NULL,
    status TEXT DEFAULT 'pending',
    progress INTEGER DEFAULT 0,
    result_files TEXT DEFAULT '[]', -- JSON array
    error TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS assets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    job_id TEXT,
    type TEXT NOT NULL DEFAULT 'image', -- 'image' or 'video'
    file_path TEXT UNIQUE NOT NULL, -- e.g. '1/saved_123.jpg'
    is_published INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS workers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    ip_address TEXT,
    status TEXT DEFAULT 'offline',
    concurrency INTEGER DEFAULT 1,
    capabilities TEXT DEFAULT '["gemini_image"]',
    config TEXT DEFAULT '{}',
    last_seen DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS system_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS xhs_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    video_path TEXT NOT NULL,
    cover_path TEXT,
    title TEXT,
    content TEXT,
    tags TEXT,
    scheduled_at DATETIME,
    is_draft INTEGER DEFAULT 0,
    publish_status TEXT DEFAULT 'pending',
    publish_url TEXT,
    error_message TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS asset_groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(user_id) REFERENCES users(id)
  );
`);

// Bootstrap initial config
const configExists = db.prepare('SELECT * FROM system_config WHERE key = ?').get('app_config');
if (!configExists) {
    const configPath = path.join(dataDir, 'config.json');
    let initialConfig = { dispatchStrategy: 'all', globalConcurrency: 3 };
    
    if (fs.existsSync(configPath)) {
        try {
            const saved = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
            initialConfig = { ...initialConfig, ...saved };
        } catch (e) {}
    }
    
    db.prepare('INSERT INTO system_config (key, value) VALUES (?, ?)').run('app_config', JSON.stringify(initialConfig));
}

// Simple auto-migration for legacy databases
try { db.exec("ALTER TABLE tasks ADD COLUMN type TEXT NOT NULL DEFAULT 'image';"); } catch (e) {}
try { db.exec("ALTER TABLE assets ADD COLUMN type TEXT NOT NULL DEFAULT 'image';"); } catch (e) {}
try { db.exec('ALTER TABLE assets ADD COLUMN job_id TEXT;'); } catch (e) {}
try { db.exec('ALTER TABLE tasks ADD COLUMN worker_id TEXT;'); } catch (e) {}
try { db.exec('ALTER TABLE tasks ADD COLUMN retry_count INTEGER DEFAULT 0;'); } catch (e) {}
try { db.exec('ALTER TABLE system_config ADD COLUMN updated_at DATETIME DEFAULT CURRENT_TIMESTAMP;'); } catch (e) {}
try { db.exec('ALTER TABLE users ADD COLUMN xhs_homepage_url TEXT;'); } catch (e) {}
try { db.exec('ALTER TABLE users ADD COLUMN bound_worker_id TEXT;'); } catch (e) {}
try { db.exec('ALTER TABLE xhs_notes ADD COLUMN is_draft INTEGER DEFAULT 0;'); } catch (e) {}
try { db.exec('ALTER TABLE assets ADD COLUMN group_id INTEGER;'); } catch (e) {}
try { db.exec('ALTER TABLE assets ADD COLUMN is_published INTEGER DEFAULT 0;'); } catch (e) {}
try { db.exec('ALTER TABLE assets ADD COLUMN video_width INTEGER;'); } catch (e) {}
try { db.exec('ALTER TABLE assets ADD COLUMN video_height INTEGER;'); } catch (e) {}
try { db.exec('ALTER TABLE assets ADD COLUMN resolution_tag TEXT;'); } catch (e) {}
try { db.exec("ALTER TABLE asset_groups ADD COLUMN type TEXT NOT NULL DEFAULT 'image';"); } catch (e) {}

// VM Account Pool (Phase 1 + Phase 2) auto-migrations
try { db.exec("ALTER TABLE workers ADD COLUMN worker_mode TEXT DEFAULT 'pool';"); } catch (e) {}
try { db.exec("ALTER TABLE workers ADD COLUMN pool_group TEXT DEFAULT 'default';"); } catch (e) {}
try { db.exec("ALTER TABLE workers ADD COLUMN pool_state TEXT DEFAULT 'offline';"); } catch (e) {}
try { db.exec('ALTER TABLE workers ADD COLUMN is_disabled INTEGER DEFAULT 0;'); } catch (e) {}
try { db.exec('ALTER TABLE workers ADD COLUMN flow_concurrency INTEGER DEFAULT 2;'); } catch (e) {}
try { db.exec('ALTER TABLE workers ADD COLUMN google_email TEXT;'); } catch (e) {}
try { db.exec('ALTER TABLE workers ADD COLUMN credits INTEGER;'); } catch (e) {}
try { db.exec('ALTER TABLE workers ADD COLUMN low_credit_threshold INTEGER DEFAULT 20;'); } catch (e) {}
try { db.exec('ALTER TABLE workers ADD COLUMN cooling_until DATETIME;'); } catch (e) {}
try { db.exec('ALTER TABLE workers ADD COLUMN last_error TEXT;'); } catch (e) {}
try { db.exec('ALTER TABLE workers ADD COLUMN success_count INTEGER DEFAULT 0;'); } catch (e) {}
try { db.exec('ALTER TABLE workers ADD COLUMN fail_count INTEGER DEFAULT 0;'); } catch (e) {}
try { db.exec('ALTER TABLE workers ADD COLUMN stats_date TEXT;'); } catch (e) {}
try { db.exec('ALTER TABLE workers ADD COLUMN active_slots INTEGER DEFAULT 0;'); } catch (e) {}
try { db.exec('ALTER TABLE workers ADD COLUMN active_summary TEXT;'); } catch (e) {}
try { db.exec('ALTER TABLE workers ADD COLUMN last_probe_at DATETIME;'); } catch (e) {}
try { db.exec('ALTER TABLE workers ADD COLUMN consecutive_transient_fails INTEGER DEFAULT 0;'); } catch (e) {}
try { db.exec('ALTER TABLE workers ADD COLUMN recovery_count INTEGER DEFAULT 0;'); } catch (e) {}
try { db.exec('ALTER TABLE workers ADD COLUMN consecutive_recovery_fails INTEGER DEFAULT 0;'); } catch (e) {}
try { db.exec('ALTER TABLE workers ADD COLUMN last_recovery_at DATETIME;'); } catch (e) {}
try { db.exec("ALTER TABLE users ADD COLUMN pool_group TEXT DEFAULT 'default';"); } catch (e) {}
try { db.exec("ALTER TABLE tasks ADD COLUMN tried_workers TEXT DEFAULT '[]';"); } catch (e) {}
try { db.exec("ALTER TABLE tasks ADD COLUMN failover_log TEXT DEFAULT '[]';"); } catch (e) {}
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pool_enrollments (
      id TEXT PRIMARY KEY,
      machine_id TEXT UNIQUE NOT NULL,
      hostname TEXT,
      node_name TEXT NOT NULL,
      ip_address TEXT,
      google_email TEXT,
      credits INTEGER,
      status TEXT NOT NULL DEFAULT 'pending',
      poll_secret TEXT NOT NULL,
      issued_worker_id TEXT,
      issued_token TEXT,
      claimed_at DATETIME,
      pool_group TEXT DEFAULT 'default',
      flow_concurrency INTEGER DEFAULT 2,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
} catch (e) {}
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS xhs_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      video_path TEXT NOT NULL,
      cover_path TEXT,
      title TEXT,
      content TEXT,
      tags TEXT,
      scheduled_at DATETIME,
      is_draft INTEGER DEFAULT 0,
      publish_status TEXT DEFAULT 'pending',
      publish_url TEXT,
      error_message TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id)
    );
  `);
} catch (e) {}

// Per-account prompt templates (isolated per user_id + type: 'image' | 'ai_video')
db.exec(`
  CREATE TABLE IF NOT EXISTS prompt_templates (
    id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    type TEXT NOT NULL DEFAULT 'image',
    name TEXT NOT NULL,
    prompt TEXT NOT NULL,
    media_json TEXT NOT NULL DEFAULT '[]',
    sort_order INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, type, id),
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_prompt_templates_user_type ON prompt_templates(user_id, type, sort_order);
`);

try {
  db.exec(`ALTER TABLE prompt_templates ADD COLUMN media_json TEXT NOT NULL DEFAULT '[]'`);
} catch (e) {}

// System-wide default prompt templates (managed exclusively by admins, visible to all users)
db.exec(`
  CREATE TABLE IF NOT EXISTS system_prompt_templates (
    id TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'image',
    name TEXT NOT NULL,
    prompt TEXT NOT NULL,
    media_json TEXT NOT NULL DEFAULT '[]',
    sort_order INTEGER DEFAULT 0,
    created_by INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (type, id)
  );
  CREATE INDEX IF NOT EXISTS idx_system_prompt_templates_type ON system_prompt_templates(type, sort_order);
`);

// Bootstrap admin user
const adminExists = db.prepare('SELECT * FROM users WHERE username = ?').get('administrator');
if (!adminExists) {
  const hashedPassword = bcrypt.hashSync('19871128', 10);
  db.prepare('INSERT INTO users (username, password, role) VALUES (?, ?, ?)').run('administrator', hashedPassword, 'admin');
}

// One-time migration of legacy shared JSON templates into administrator's private templates
const templatesMigrated = db.prepare('SELECT value FROM system_config WHERE key = ?').get('prompt_templates_migrated_v1');
if (!templatesMigrated) {
  try {
    const ownerRow = (
      db.prepare('SELECT id FROM users WHERE username = ?').get('administrator') ||
      db.prepare('SELECT id FROM users ORDER BY id ASC LIMIT 1').get()
    ) as { id: number } | undefined;

    if (ownerRow && ownerRow.id) {
      const legacySources: Array<{ file: string; type: 'image' | 'ai_video' }> = [
        { file: path.join(dataDir, 'templates.json'), type: 'image' },
        { file: path.join(dataDir, 'ai_video_templates.json'), type: 'ai_video' }
      ];
      const insertTpl = db.prepare(`
        INSERT OR IGNORE INTO prompt_templates (id, user_id, type, name, prompt, sort_order)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      const migrateTx = db.transaction(() => {
        for (const src of legacySources) {
          if (!fs.existsSync(src.file)) continue;
          try {
            const raw = fs.readFileSync(src.file, 'utf-8').replace(/^\uFEFF/, '');
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed)) continue;
            parsed.forEach((item: any, idx: number) => {
              const name = typeof item?.name === 'string' ? item.name.trim() : '';
              const prompt = typeof item?.prompt === 'string' ? item.prompt.trim() : '';
              if (!name || !prompt) return;
              const id = typeof item?.id === 'string' && item.id.trim()
                ? item.id.trim()
                : `${Date.now()}_${idx}`;
              insertTpl.run(id, ownerRow.id, src.type, name.slice(0, 200), prompt.slice(0, 20000), idx);
            });
          } catch {}
        }
        db.prepare('INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)')
          .run('prompt_templates_migrated_v1', '1');
      });
      migrateTx();
    }
  } catch (err) {
    console.warn('[DB] Failed to migrate legacy prompt templates:', err);
  }
}

export default db;

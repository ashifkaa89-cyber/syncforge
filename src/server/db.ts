import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import bcrypt from 'bcryptjs'
import { DEMO, DEMO_PROJECT, DEMO_WORKSPACE } from './demo.js'
import { id, now } from './util.js'

const require = createRequire(import.meta.url)
const { DatabaseSync } = require(['node', 'sqlite'].join(':')) as typeof import('node:sqlite')

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  password_hash TEXT,
  github_id TEXT UNIQUE,
  verified_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS email_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  ai_token_budget INTEGER NOT NULL DEFAULT 200000,
  ai_tokens_used INTEGER NOT NULL DEFAULT 0,
  run_concurrency INTEGER NOT NULL DEFAULT 4,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS memberships (
  user_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  role TEXT NOT NULL,
  project_id TEXT,
  invite_id TEXT,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, workspace_id)
);
CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  project_id TEXT,
  role TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  max_uses INTEGER NOT NULL,
  uses INTEGER NOT NULL DEFAULT 0,
  revoked_at INTEGER,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  parent_project_id TEXT,
  branched_from_seq INTEGER,
  created_by TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS doc_updates (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  hash TEXT NOT NULL,
  payload BLOB NOT NULL,
  author_id TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(project_id, hash)
);
CREATE INDEX IF NOT EXISTS idx_updates_project ON doc_updates(project_id, seq);
CREATE TABLE IF NOT EXISTS doc_snapshots (
  project_id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  snapshot BLOB NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS checkpoints (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  seq INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS file_index (
  project_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  parent_id TEXT,
  type TEXT NOT NULL,
  path TEXT NOT NULL,
  PRIMARY KEY (project_id, file_id)
);
CREATE INDEX IF NOT EXISTS idx_files_project ON file_index(project_id);
CREATE TABLE IF NOT EXISTS comment_threads (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  anchor_json TEXT NOT NULL,
  resolved INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS comment_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  workspace_id TEXT,
  project_id TEXT,
  body TEXT NOT NULL,
  read_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  language TEXT NOT NULL,
  file_path TEXT,
  status TEXT NOT NULL,
  exit_code INTEGER,
  signal TEXT,
  message TEXT,
  cpu_ms INTEGER,
  mem_peak_kb INTEGER,
  output TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  actor_id TEXT,
  action TEXT NOT NULL,
  target TEXT,
  metadata TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_ws ON audit_events(workspace_id, created_at);
CREATE TABLE IF NOT EXISTS ai_chunks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  path TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  content TEXT NOT NULL,
  embedding TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_project ON ai_chunks(project_id);
CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS run_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  at INTEGER NOT NULL
);
`

export type AppDb = InstanceType<typeof DatabaseSync>

export function openDatabase(file: string): AppDb {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode=WAL;')
  db.exec('PRAGMA synchronous=NORMAL;')
  db.exec('PRAGMA busy_timeout=5000;')
  db.exec('PRAGMA foreign_keys=ON;')
  db.exec(SCHEMA)
  return db
}

export function audit(db: AppDb, workspaceId: string, actorId: string | null, action: string, target = '', metadata: unknown = null) {
  db.prepare(
    'INSERT INTO audit_events (id, workspace_id, actor_id, action, target, metadata, created_at) VALUES (?,?,?,?,?,?,?)',
  ).run(id(), workspaceId, actorId, action, target, metadata ? JSON.stringify(metadata) : null, now())
}

export function seedDemo(db: AppDb, rounds = 10) {
  const existing = db.prepare('SELECT id FROM users WHERE email=?').get(DEMO.owner.email)
  if (existing) return
  const owner = insertUser(db, DEMO.owner, rounds)
  const editor = insertUser(db, DEMO.editor, rounds)
  const viewer = insertUser(db, DEMO.viewer, rounds)
  const wsId = id()
  const ts = now()
  db.prepare(
    'INSERT INTO workspaces (id, name, owner_id, ai_token_budget, ai_tokens_used, run_concurrency, created_at) VALUES (?,?,?,?,?,?,?)',
  ).run(wsId, DEMO_WORKSPACE, owner, 200000, 0, 4, ts)
  const add = db.prepare(
    'INSERT INTO memberships (user_id, workspace_id, role, project_id, invite_id, expires_at, created_at) VALUES (?,?,?,?,?,?,?)',
  )
  add.run(owner, wsId, 'owner', null, null, null, ts)
  add.run(editor, wsId, 'editor', null, null, null, ts)
  add.run(viewer, wsId, 'viewer', null, null, null, ts)
  const projectId = id()
  db.prepare(
    'INSERT INTO projects (id, workspace_id, name, parent_project_id, branched_from_seq, created_by, created_at) VALUES (?,?,?,?,?,?,?)',
  ).run(projectId, wsId, DEMO_PROJECT, null, null, owner, ts)
  audit(db, wsId, owner, 'workspace.create', wsId, { name: DEMO_WORKSPACE })
  return { workspaceId: wsId, projectId, ownerId: owner, editorId: editor, viewerId: viewer }
}

function insertUser(db: AppDb, user: { email: string; password: string; name: string }, rounds: number) {
  const userId = id()
  const hash = bcrypt.hashSync(user.password, rounds)
  db.prepare('INSERT INTO users (id, email, name, password_hash, github_id, verified_at, created_at) VALUES (?,?,?,?,?,?,?)').run(
    userId,
    user.email,
    user.name,
    hash,
    null,
    now(),
    now(),
  )
  return userId
}

export function findDemoProject(db: AppDb) {
  return db
    .prepare(
      `SELECT p.*, w.name AS workspace_name FROM projects p
       JOIN workspaces w ON w.id=p.workspace_id
       WHERE p.name=? AND w.name=?`,
    )
    .get(DEMO_PROJECT, DEMO_WORKSPACE) as any
}

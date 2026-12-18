import bcrypt from 'bcryptjs'
import type { AppDb } from './db.js'
import { id, now, randomToken, sha256 } from './util.js'
import { log } from './util.js'

export const SESSION_COOKIE = 'sf_session'
const SESSION_MS = 7 * 24 * 60 * 60 * 1000

export function hashPassword(password: string, rounds: number) {
  return bcrypt.hash(password, rounds)
}

export function checkPassword(password: string, hash: string | null) {
  if (!hash) return Promise.resolve(false)
  return bcrypt.compare(password, hash)
}

export function createSession(db: AppDb, userId: string) {
  const token = randomToken()
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?,?,?,?)').run(
    sha256(token),
    userId,
    now() + SESSION_MS,
    now(),
  )
  return token
}

export function destroySession(db: AppDb, token: string) {
  if (!token) return
  db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha256(token))
}

export function userFromToken(db: AppDb, token: string | undefined | null) {
  if (!token) return null
  return (
    (db
      .prepare(
        `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash=? AND s.expires_at > ?`,
      )
      .get(sha256(token), now()) as any) || null
  )
}

export function issueEmailToken(db: AppDb, userId: string, purpose: 'verify' | 'reset', ttlMs: number) {
  const token = randomToken()
  db.prepare('INSERT INTO email_tokens (token_hash, user_id, purpose, expires_at, used_at) VALUES (?,?,?,?,NULL)').run(
    sha256(token),
    userId,
    purpose,
    now() + ttlMs,
  )
  return token
}

export function consumeEmailToken(db: AppDb, token: string, purpose: 'verify' | 'reset') {
  if (!token) return null
  const hash = sha256(token)
  const row = db.prepare('SELECT * FROM email_tokens WHERE token_hash=? AND purpose=?').get(hash, purpose) as any
  if (!row || row.used_at || row.expires_at < now()) return null
  const result = db.prepare('UPDATE email_tokens SET used_at=? WHERE token_hash=? AND used_at IS NULL').run(now(), hash)
  if (!result.changes) return null
  return row
}

export function smtpConfigured() {
  return Boolean(process.env.SMTP_HOST)
}

export async function sendMail(db: AppDb, to: string, subject: string, text: string) {
  db.prepare('INSERT INTO outbox (id, to_email, subject, body, created_at) VALUES (?,?,?,?,?)').run(id(), to, subject, text, now())
  if (!smtpConfigured()) return { delivered: false }
  try {
    const nodemailer = await import('nodemailer')
    const transport = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === '1',
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS || '' } : undefined,
    })
    await transport.sendMail({
      from: process.env.SMTP_FROM || 'SyncForge <noreply@syncforge.local>',
      to,
      subject,
      text,
    })
    return { delivered: true }
  } catch (err) {
    log('error', 'email delivery failed', { error: String(err) })
    return { delivered: false, error: String(err) }
  }
}

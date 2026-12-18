import { createHash, randomBytes, randomUUID } from 'node:crypto'

export const PALETTE = ['#e2a15a', '#7eb6ff', '#8dcea0', '#ff8d9a', '#d2a4ff', '#f0d36a', '#7ad7d2', '#ffb07a']

export class HttpError extends Error {
  status: number
  code: string
  constructor(status: number, message: string, code = '') {
    super(message)
    this.status = status
    this.code = code || (status === 403 ? 'forbidden' : status === 401 ? 'unauthorized' : 'error')
  }
}

export const id = () => randomUUID()

export function sha256(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex')
}

export function randomToken(bytes = 32) {
  return randomBytes(bytes).toString('base64url')
}

export function colorFor(seed: string) {
  let h = 0
  for (const c of seed) h = (h * 33 + c.charCodeAt(0)) >>> 0
  return PALETTE[h % PALETTE.length]
}

export function validEmail(email: string) {
  return typeof email === 'string' && email.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
}

export function validSegment(name: string) {
  return typeof name === 'string' && name.length > 0 && name.length <= 120 && !/[\\/\0]/.test(name) && name !== '.' && name !== '..'
}

export function now() {
  return Date.now()
}

export function blob(value: Uint8Array | Buffer) {
  return Buffer.from(value)
}

export function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value
  return Buffer.from(value as Buffer)
}

const recent: Array<Record<string, unknown>> = []

export function log(level: string, msg: string, fields: Record<string, unknown> = {}) {
  const row = { ts: new Date().toISOString(), level, msg, ...fields }
  console.log(JSON.stringify(row))
  if (level === 'error') {
    recent.push(row)
    if (recent.length > 100) recent.shift()
  }
}

export function recentErrors() {
  return recent.slice()
}

export function canEdit(role: string) {
  return role === 'owner' || role === 'editor' || role === 'guest'
}

export function canRun(role: string) {
  return canEdit(role)
}

export function canAdmin(role: string) {
  return role === 'owner'
}

export function canComment(role: string) {
  return role === 'owner' || role === 'editor' || role === 'viewer' || role === 'guest'
}

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'
import * as awarenessProtocol from 'y-protocols/awareness'
import * as syncProtocol from 'y-protocols/sync'
import { WebSocket } from 'ws'
import * as Y from 'yjs'
import { start, type StartOpts } from '../src/server/main.js'

process.env.AI_STREAM_DELAY_MS = '0'

export async function boot(opts: StartOpts = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-test-'))
  const running = await start({
    dataDir,
    port: 0,
    host: '127.0.0.1',
    rounds: 4,
    seed: true,
    handleSignals: false,
    ...opts,
  })
  return running
}

export async function login(base: string, email: string, password: string) {
  const res = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0]
  const body = await res.json()
  return { status: res.status, cookie, body }
}

export function authed(base: string, cookie: string) {
  return async function call(method: string, urlPath: string, body?: unknown) {
    const res = await fetch(base + urlPath, {
      method,
      headers: { 'content-type': 'application/json', cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    let json: any = null
    try { json = text ? JSON.parse(text) : null } catch { json = { raw: text } }
    return { status: res.status, json, text, headers: res.headers }
  }
}

export async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms = 4000): Promise<T> {
  const start = Date.now()
  while (Date.now() - start < ms) {
    const value = await fn()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('timed out')
}

export class SyncClient {
  doc = new Y.Doc()
  awareness = new awarenessProtocol.Awareness(this.doc)
  ws: WebSocket | null = null
  json: any[] = []
  closed: { code: number; reason: string } | null = null

  constructor(private url: string, private cookie: string) {
    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === 'remote' || !this.ws || this.ws.readyState !== WebSocket.OPEN) return
      const enc = encoding.createEncoder()
      encoding.writeVarUint(enc, 0)
      syncProtocol.writeUpdate(enc, update)
      this.ws.send(encoding.toUint8Array(enc))
    })
    this.awareness.on('update', ({ added, updated, removed }: any, origin: unknown) => {
      if (origin === 'remote' || !this.ws || this.ws.readyState !== WebSocket.OPEN) return
      const changed = added.concat(updated, removed)
      const enc = encoding.createEncoder()
      encoding.writeVarUint(enc, 1)
      encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed))
      this.ws.send(encoding.toUint8Array(enc))
    })
  }

  connect() {
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.url, { headers: { Cookie: this.cookie } })
      this.ws = ws
      const fail = (err: Error) => reject(err)
      ws.once('error', fail)
      ws.once('open', () => {
        ws.off('error', fail)
        const enc = encoding.createEncoder()
        encoding.writeVarUint(enc, 0)
        syncProtocol.writeSyncStep1(enc, this.doc)
        ws.send(encoding.toUint8Array(enc))
        resolve()
      })
      ws.on('message', (data, isBinary) => {
        if (!isBinary) {
          try { this.json.push(JSON.parse(data.toString())) } catch { /* ignore */ }
          return
        }
        const bytes = data instanceof Buffer ? new Uint8Array(data) : new Uint8Array(data as ArrayBuffer)
        const dec = decoding.createDecoder(bytes)
        const type = decoding.readVarUint(dec)
        if (type === 0) {
          const enc = encoding.createEncoder()
          encoding.writeVarUint(enc, 0)
          const reply = syncProtocol.readSyncMessage(dec, enc, this.doc, 'remote')
          void reply
          if (encoding.length(enc) > 1 && ws.readyState === WebSocket.OPEN) ws.send(encoding.toUint8Array(enc))
        } else if (type === 1) {
          awarenessProtocol.applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(dec), 'remote')
        }
      })
      ws.on('close', (code, reason) => {
        this.closed = { code, reason: reason.toString() }
      })
    })
  }

  close() {
    this.ws?.close()
  }
}

export async function sse(base: string, cookie: string, urlPath: string, body: unknown) {
  const res = await fetch(base + urlPath, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  const events: Array<{ event: string; data: any }> = []
  for (const block of text.split('\n\n')) {
    if (!block.trim()) continue
    const event = block.split('\n').find((line) => line.startsWith('event:'))?.slice(6).trim() || ''
    const dataLine = block.split('\n').find((line) => line.startsWith('data:'))?.slice(5).trim()
    if (!event) continue
    events.push({ event, data: dataLine ? JSON.parse(dataLine) : null })
  }
  return { status: res.status, events, text }
}

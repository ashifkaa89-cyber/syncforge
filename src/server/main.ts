import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import cookieParser from 'cookie-parser'
import express from 'express'
import { WebSocketServer } from 'ws'
import { projectAccess } from './access.js'
import { userFromToken } from './auth.js'
import type { Ctx } from './ctx.js'
import { openDatabase, seedDemo } from './db.js'
import { registerRoutes } from './routes.js'
import { warmGoCache } from './sandbox.js'
import { seedStarter } from './starter.js'
import { SyncHub, syncSecret, type Conn } from './sync.js'
import { HttpError, log } from './util.js'

export type StartOpts = {
  dataDir?: string
  port?: number
  host?: string
  seed?: boolean
  rounds?: number
  peerUrls?: string[]
  handleSignals?: boolean
}

let goWarm: Promise<void> | null = null

function ensureGo() {
  if (!goWarm) {
    const dir = path.join(process.env.GOCACHE_DIR || '/tmp/syncforge-gocache')
    goWarm = warmGoCache(dir).catch((err) => {
      log('error', 'go cache warm failed', { error: String(err) })
    })
  }
  return goWarm
}

function cookieValue(header: string | undefined, name: string) {
  if (!header) return ''
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) return decodeURIComponent(rest.join('='))
  }
  return ''
}

export async function start(opts: StartOpts = {}) {
  const dataDir = path.resolve(opts.dataDir || process.env.DATA_DIR || path.join(process.cwd(), 'data'))
  fs.mkdirSync(dataDir, { recursive: true })
  const db = openDatabase(path.join(dataDir, 'syncforge.db'))
  const seed = opts.seed ?? process.env.SEED_DEMO !== 'false'
  const rounds = opts.rounds ?? Number(process.env.BCRYPT_ROUNDS || 10)
  if (seed) seedDemo(db, rounds)
  const hub = new SyncHub(db, syncSecret(dataDir))
  hub.setPeers(opts.peerUrls || (process.env.PEER_URLS || '').split(',').map((item) => item.trim()).filter(Boolean))
  const ctx: Ctx = { db, hub, rounds, seed, runs: new Map(), terminals: new Map(), metrics: { runs: 0, errors: 0 } }
  if (seed) seedStarter(db, hub)
  await ensureGo()

  const app = express()
  app.set('trust proxy', 1)
  app.disable('x-powered-by')
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Frame-Options', 'DENY')
    next()
  })
  app.use(express.json({ limit: '4mb' }))
  app.use(cookieParser())
  registerRoutes(app, ctx)

  const dist = path.resolve('dist')
  if (fs.existsSync(path.join(dist, 'index.html'))) {
    app.use(express.static(dist, { index: false }))
    app.get(/^(?!\/api|\/ws|\/metrics|\/health|\/internal).*/, (req, res, next) => {
      if (req.method !== 'GET') return next()
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; font-src 'self'; base-uri 'self'; frame-ancestors 'none'",
      )
      res.sendFile(path.join(dist, 'index.html'))
    })
  }

  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message, code: err.code })
      return
    }
    if (err?.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'Invalid JSON' })
      return
    }
    ctx.metrics.errors++
    log('error', 'request failed', { error: err?.stack || String(err) })
    res.status(500).json({ error: 'Internal error' })
  })

  const server = http.createServer(app)
  const wss = new WebSocketServer({ server, path: '/ws' })
  wss.on('connection', (ws, req) => {
    try {
      const url = new URL(req.url || '', 'http://localhost')
      const projectId = url.searchParams.get('projectId') || ''
      const token = cookieValue(req.headers.cookie, 'sf_session')
      const user = userFromToken(db, token)
      if (!user || !user.verified_at) {
        ws.close(4001, 'unauthorized')
        return
      }
      const access = projectAccess(db, user, projectId, 'read')
      const conn: Conn = {
        ws,
        userId: user.id,
        name: user.name,
        projectId,
        workspaceId: access.project.workspace_id,
        role: access.member.role,
        inviteId: access.member.invite_id || null,
        expiresAt: access.member.expires_at || null,
        awarenessIds: new Set(),
      }
      hub.attach(conn)
      ws.on('message', (data, isBinary) => {
        try {
          if (isBinary) {
            const bytes = data instanceof Buffer ? new Uint8Array(data) : new Uint8Array(data as ArrayBuffer)
            hub.handleMessage(conn, bytes)
            return
          }
          const msg = JSON.parse(data.toString())
          if (msg?.type === 'run-stdin') {
            const handle = ctx.runs.get(String(msg.runId || ''))
            if (handle && handle.projectId === conn.projectId && access.member.role !== 'viewer') handle.sandbox.writeStdin(String(msg.data ?? ''))
            return
          }
          if (msg?.type === 'terminal-input') {
            if (access.member.role === 'viewer') {
              ws.send(JSON.stringify({ type: 'error', code: 'forbidden', message: 'Viewers cannot use the terminal' }))
              return
            }
            ctx.terminals.get(conn.projectId)?.sandbox.writeStdin(String(msg.data ?? ''))
            return
          }
          hub.handleControl(conn, msg)
        } catch (err) {
          log('error', 'ws message failed', { error: String(err) })
        }
      })
      ws.on('close', () => hub.detach(conn))
      ws.on('error', () => hub.detach(conn))
    } catch (err) {
      const reason = err instanceof HttpError ? err.message : 'forbidden'
      try { ws.close(4003, reason.slice(0, 80)) } catch { /* ignore */ }
    }
  })

  const port = opts.port ?? Number(process.env.PORT || 8080)
  const host = opts.host || process.env.HOST || '0.0.0.0'
  await new Promise<void>((resolve) => server.listen(port, host, resolve))
  const address = server.address()
  const bound = typeof address === 'object' && address ? address.port : port
  console.log(`SYNCFORGE_READY ${bound}`)
  log('info', 'listening', { port: bound, host, dataDir })

  const close = async () => {
    const pending = [...ctx.runs.values(), ...ctx.terminals.values()].map((item) => item.sandbox.done)
    for (const run of ctx.runs.values()) run.sandbox.kill('stopped')
    for (const terminal of ctx.terminals.values()) terminal.sandbox.kill('stopped')
    await Promise.race([
      Promise.allSettled(pending),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ])
    hub.stop()
    for (const client of wss.clients) client.terminate()
    await new Promise<void>((resolve) => wss.close(() => resolve()))
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    try { (db as any).close?.() } catch { /* ignore */ }
  }

  if (opts.handleSignals !== false && opts.port === undefined) {
    const shutdown = () => { void close().finally(() => process.exit(0)) }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  }

  return { server, baseUrl: `http://127.0.0.1:${bound}`, port: bound, db, hub, ctx, close }
}

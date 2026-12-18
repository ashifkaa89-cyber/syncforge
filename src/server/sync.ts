import { createHash } from 'node:crypto'
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'
import * as syncProtocol from 'y-protocols/sync'
import * as awarenessProtocol from 'y-protocols/awareness'
import * as Y from 'yjs'
import type { WebSocket } from 'ws'
import { listFiles } from '../shared/files.js'
import { reindexProject } from './ai.js'
import type { AppDb } from './db.js'
import { audit } from './db.js'
import { blob, canEdit, HttpError, log, sha256, toBytes } from './util.js'

export const MSG_SYNC = 0
export const MSG_AWARENESS = 1

export type Conn = {
  ws: WebSocket
  userId: string
  name: string
  projectId: string
  workspaceId: string
  role: string
  inviteId: string | null
  expiresAt: number | null
  awarenessIds: Set<number>
}

type Room = {
  projectId: string
  workspaceId: string
  doc: Y.Doc
  awareness: awarenessProtocol.Awareness
  conns: Set<Conn>
  loading: boolean
  fileSig: string
  aiTimer?: NodeJS.Timeout
  snapTimer?: NodeJS.Timeout
  updatesSinceSnap: number
}

export type SyncOrigin = { userId?: string | null; connId?: Conn; server?: boolean }

function hashUpdate(update: Uint8Array) {
  return createHash('sha256').update(update).digest('hex')
}

function encodeSyncUpdate(update: Uint8Array) {
  const enc = encoding.createEncoder()
  encoding.writeVarUint(enc, MSG_SYNC)
  syncProtocol.writeUpdate(enc, update)
  return encoding.toUint8Array(enc)
}

function encodeAwareness(update: Uint8Array) {
  const enc = encoding.createEncoder()
  encoding.writeVarUint(enc, MSG_AWARENESS)
  encoding.writeVarUint8Array(enc, update)
  return encoding.toUint8Array(enc)
}

export class SyncHub {
  rooms = new Map<string, Room>()
  userConns = new Map<string, Set<Conn>>()
  peers: string[] = []
  edits = 0
  private sweepTimer: NodeJS.Timeout

  constructor(
    public db: AppDb,
    public secret: string,
  ) {
    this.sweepTimer = setInterval(() => this.sweep(), 1000)
    this.sweepTimer.unref?.()
  }

  setPeers(urls: string[]) {
    this.peers = urls.filter(Boolean)
  }

  stop() {
    clearInterval(this.sweepTimer)
    for (const room of this.rooms.values()) {
      clearTimeout(room.aiTimer)
      clearTimeout(room.snapTimer)
    }
  }

  getRoom(projectId: string): Room {
    const existing = this.rooms.get(projectId)
    if (existing) return existing
    const project = this.db.prepare('SELECT * FROM projects WHERE id=?').get(projectId) as any
    if (!project) throw new HttpError(404, 'Project not found')
    const doc = new Y.Doc()
    const room: Room = {
      projectId,
      workspaceId: project.workspace_id,
      doc,
      awareness: new awarenessProtocol.Awareness(doc),
      conns: new Set(),
      loading: true,
      fileSig: '',
      updatesSinceSnap: 0,
    }
    const snap = this.db.prepare('SELECT seq, snapshot FROM doc_snapshots WHERE project_id=?').get(projectId) as any
    if (snap?.snapshot) Y.applyUpdate(doc, toBytes(snap.snapshot), 'load')
    const rows = this.db
      .prepare('SELECT payload FROM doc_updates WHERE project_id=? AND seq>? ORDER BY seq')
      .all(projectId, snap?.seq || 0) as any[]
    for (const row of rows) Y.applyUpdate(doc, toBytes(row.payload), 'load')
    room.loading = false
    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (room.loading || origin === 'load') return
      const typed = origin && typeof origin === 'object' ? (origin as SyncOrigin) : undefined
      if (origin !== 'peer') {
        this.persist(room, update, typed?.userId || null)
        void this.forward(room, update, typed?.userId || null)
      }
      this.edits++
      this.broadcastUpdate(room, update, typed?.connId)
      this.syncFileIndex(room)
      this.scheduleAi(room)
      this.scheduleSnapshot(room)
    })
    room.awareness.on('update', ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
      const conn = origin as Conn | null
      if (conn && conn.awarenessIds) for (const clientId of added) conn.awarenessIds.add(clientId)
      const changed = added.concat(updated, removed)
      if (changed.length === 0) return
      const payload = encodeAwareness(awarenessProtocol.encodeAwarenessUpdate(room.awareness, changed))
      for (const peer of room.conns) {
        if (peer === conn) continue
        if (peer.ws.readyState === 1) peer.ws.send(payload)
      }
    })
    this.syncFileIndex(room)
    this.rooms.set(projectId, room)
    return room
  }

  private persist(room: Room, update: Uint8Array, authorId: string | null) {
    const hash = hashUpdate(update)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare('INSERT OR IGNORE INTO doc_updates (project_id, hash, payload, author_id, created_at) VALUES (?,?,?,?,?)')
        .run(room.projectId, hash, blob(update), authorId, Date.now())
      this.db.exec('COMMIT')
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw err
    }
  }

  private async forward(room: Room, update: Uint8Array, authorId: string | null) {
    if (this.peers.length === 0) return
    const body = JSON.stringify({ projectId: room.projectId, update: Buffer.from(update).toString('base64'), authorId })
    await Promise.all(
      this.peers.map(async (peer) => {
        try {
          await fetch(peer.replace(/\/$/, '') + '/internal/sync', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-sync-secret': this.secret },
            body,
          })
        } catch (err) {
          log('error', 'peer forward failed', { peer, error: String(err) })
        }
      }),
    )
  }

  applyPeer(projectId: string, update: Uint8Array) {
    const room = this.getRoom(projectId)
    Y.applyUpdate(room.doc, update, 'peer')
  }

  private broadcastUpdate(room: Room, update: Uint8Array, except?: Conn) {
    const payload = encodeSyncUpdate(update)
    for (const conn of room.conns) {
      if (conn === except) continue
      if (conn.ws.readyState === 1) conn.ws.send(payload)
    }
  }

  syncFileIndex(room: Room) {
    const files = listFiles(room.doc)
    const sig = files.map((f) => `${f.id}|${f.name}|${f.parentId || ''}|${f.type}|${f.path}`).join('\n')
    if (sig === room.fileSig) return
    room.fileSig = sig
    const seen = new Set(files.map((f) => f.id))
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const upsert = this.db.prepare(
        `INSERT INTO file_index (file_id, project_id, workspace_id, name, parent_id, type, path)
         VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(project_id, file_id) DO UPDATE SET name=excluded.name, parent_id=excluded.parent_id, type=excluded.type, path=excluded.path, workspace_id=excluded.workspace_id`,
      )
      for (const file of files) upsert.run(file.id, room.projectId, room.workspaceId, file.name, file.parentId, file.type, file.path)
      const existing = this.db.prepare('SELECT file_id FROM file_index WHERE project_id=?').all(room.projectId) as any[]
      const del = this.db.prepare('DELETE FROM file_index WHERE project_id=? AND file_id=?')
      for (const row of existing) if (!seen.has(row.file_id)) del.run(room.projectId, row.file_id)
      this.db.exec('COMMIT')
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw err
    }
  }

  private scheduleAi(room: Room) {
    clearTimeout(room.aiTimer)
    room.aiTimer = setTimeout(() => {
      try {
        reindexProject(this.db, room.projectId, room.doc)
      } catch (err) {
        log('error', 'reindex failed', { projectId: room.projectId, error: String(err) })
      }
    }, 200)
  }

  reindexNow(projectId: string) {
    const room = this.getRoom(projectId)
    clearTimeout(room.aiTimer)
    reindexProject(this.db, projectId, room.doc)
  }

  private scheduleSnapshot(room: Room) {
    room.updatesSinceSnap++
    if (room.updatesSinceSnap < 200) return
    clearTimeout(room.snapTimer)
    room.snapTimer = setTimeout(() => {
      try {
        const seqRow = this.db.prepare('SELECT MAX(seq) AS seq FROM doc_updates WHERE project_id=?').get(room.projectId) as any
        const snapshot = Y.encodeStateAsUpdate(room.doc)
        this.db
          .prepare(
            `INSERT INTO doc_snapshots (project_id, seq, snapshot, updated_at) VALUES (?,?,?,?)
             ON CONFLICT(project_id) DO UPDATE SET seq=excluded.seq, snapshot=excluded.snapshot, updated_at=excluded.updated_at`,
          )
          .run(room.projectId, seqRow?.seq || 0, blob(snapshot), Date.now())
        room.updatesSinceSnap = 0
      } catch (err) {
        log('error', 'snapshot failed', { error: String(err) })
      }
    }, 50)
  }

  attach(conn: Conn) {
    const room = this.getRoom(conn.projectId)
    room.conns.add(conn)
    let set = this.userConns.get(conn.userId)
    if (!set) {
      set = new Set()
      this.userConns.set(conn.userId, set)
    }
    set.add(conn)
    const step = encoding.createEncoder()
    encoding.writeVarUint(step, MSG_SYNC)
    syncProtocol.writeSyncStep1(step, room.doc)
    conn.ws.send(encoding.toUint8Array(step))
    const states = [...room.awareness.getStates().keys()]
    if (states.length) conn.ws.send(encodeAwareness(awarenessProtocol.encodeAwarenessUpdate(room.awareness, states)))
    conn.ws.send(JSON.stringify({ type: 'hello', role: conn.role, projectId: conn.projectId, userId: conn.userId }))
    audit(this.db, conn.workspaceId, conn.userId, 'presence.join', conn.projectId, { role: conn.role })
  }

  detach(conn: Conn) {
    const room = this.rooms.get(conn.projectId)
    if (room) {
      room.conns.delete(conn)
      if (conn.awarenessIds.size) awarenessProtocol.removeAwarenessStates(room.awareness, [...conn.awarenessIds], null)
    }
    this.userConns.get(conn.userId)?.delete(conn)
  }

  handleMessage(conn: Conn, data: Uint8Array) {
    const room = this.getRoom(conn.projectId)
    const dec = decoding.createDecoder(data)
    const type = decoding.readVarUint(dec)
    if (type === MSG_SYNC) {
      const pos = dec.pos
      const inner = decoding.readVarUint(dec)
      dec.pos = pos
      if ((inner === syncProtocol.messageYjsSyncStep2 || inner === syncProtocol.messageYjsUpdate) && !canEdit(conn.role)) {
        this.sendJSON(conn, { type: 'error', code: 'forbidden', message: 'Viewers cannot edit this project' })
        return
      }
      const enc = encoding.createEncoder()
      encoding.writeVarUint(enc, MSG_SYNC)
      syncProtocol.readSyncMessage(dec, enc, room.doc, { userId: conn.userId, connId: conn } satisfies SyncOrigin)
      if (encoding.length(enc) > 1) conn.ws.send(encoding.toUint8Array(enc))
      return
    }
    if (type === MSG_AWARENESS) {
      awarenessProtocol.applyAwarenessUpdate(room.awareness, decoding.readVarUint8Array(dec), conn)
    }
  }

  handleControl(conn: Conn, msg: any) {
    if (msg?.type === 'ping') this.sendJSON(conn, { type: 'pong' })
  }

  sendJSON(conn: Conn, msg: unknown) {
    if (conn.ws.readyState === 1) conn.ws.send(JSON.stringify(msg))
  }

  broadcastJSON(projectId: string, msg: unknown) {
    const room = this.rooms.get(projectId)
    if (!room) return
    const data = JSON.stringify(msg)
    for (const conn of room.conns) if (conn.ws.readyState === 1) conn.ws.send(data)
  }

  sendToUser(userId: string, msg: unknown) {
    const data = JSON.stringify(msg)
    for (const conn of this.userConns.get(userId) || []) if (conn.ws.readyState === 1) conn.ws.send(data)
  }

  kickInvite(inviteId: string, reason = 'invite_revoked') {
    for (const room of this.rooms.values()) {
      for (const conn of [...room.conns]) {
        if (conn.inviteId === inviteId) this.kick(conn, reason)
      }
    }
  }

  kickUser(userId: string, workspaceId: string, reason: string) {
    for (const conn of [...(this.userConns.get(userId) || [])]) {
      if (conn.workspaceId === workspaceId) this.kick(conn, reason)
    }
  }

  private kick(conn: Conn, reason: string) {
    try {
      this.sendJSON(conn, { type: 'kicked', reason })
      conn.ws.close(4003, reason)
    } catch {
      /* ignore */
    }
    this.detach(conn)
  }

  private sweep() {
    const ts = Date.now()
    for (const room of this.rooms.values()) {
      for (const conn of [...room.conns]) {
        if (conn.expiresAt && conn.expiresAt <= ts) {
          this.kick(conn, 'access_expired')
          continue
        }
        if (conn.inviteId) {
          const invite = this.db.prepare('SELECT revoked_at, expires_at FROM invites WHERE id=?').get(conn.inviteId) as any
          if (!invite || invite.revoked_at || (invite.expires_at && invite.expires_at <= ts)) this.kick(conn, 'invite_revoked')
        }
      }
    }
  }

  connectionCount(workspaceId?: string) {
    let n = 0
    for (const room of this.rooms.values()) {
      if (workspaceId && room.workspaceId !== workspaceId) continue
      n += room.conns.size
    }
    return n
  }
}

export function syncSecret(dataDir: string) {
  return process.env.SYNC_SECRET || sha256(dataDir).slice(0, 32)
}

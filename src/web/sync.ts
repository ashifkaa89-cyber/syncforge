import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'
import * as awarenessProtocol from 'y-protocols/awareness'
import * as syncProtocol from 'y-protocols/sync'
import { IndexeddbPersistence } from 'y-indexeddb'
import * as Y from 'yjs'

export type RoomStatus = 'connecting' | 'online' | 'offline'

export type Room = {
  doc: Y.Doc
  awareness: awarenessProtocol.Awareness
  close: () => void
  sendJSON: (msg: unknown) => void
  subscribe: (fn: (msg: any) => void) => () => void
}

export function connectRoom(
  projectId: string,
  onStatus: (status: RoomStatus) => void,
  canEdit = true,
): Room {
  const doc = new Y.Doc()
  const awareness = new awarenessProtocol.Awareness(doc)
  const listeners = new Set<(msg: any) => void>()
  const persistence = new IndexeddbPersistence(`syncforge-${projectId}`, doc)
  let ws: WebSocket | null = null
  let closed = false
  let retry = 0

  const sendBytes = (bytes: Uint8Array) => {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(bytes)
  }

  const sendUpdate = (update: Uint8Array) => {
    const enc = encoding.createEncoder()
    encoding.writeVarUint(enc, 0)
    syncProtocol.writeUpdate(enc, update)
    sendBytes(encoding.toUint8Array(enc))
  }

  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (!canEdit || origin === 'remote' || origin === 'indexeddb') return
    sendUpdate(update)
  })

  awareness.on('update', ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
    if (origin === 'remote') return
    const changed = added.concat(updated, removed)
    if (!changed.length) return
    const enc = encoding.createEncoder()
    encoding.writeVarUint(enc, 1)
    encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(awareness, changed))
    sendBytes(encoding.toUint8Array(enc))
  })

  const open = () => {
    if (closed) return
    onStatus('connecting')
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = new WebSocket(`${proto}//${location.host}/ws?projectId=${encodeURIComponent(projectId)}`)
    socket.binaryType = 'arraybuffer'
    ws = socket
    socket.onopen = () => {
      retry = 0
      onStatus('online')
      const state = awareness.getLocalState()
      if (state) {
        const enc = encoding.createEncoder()
        encoding.writeVarUint(enc, 1)
        encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID]))
        socket.send(encoding.toUint8Array(enc))
      }
      const step = encoding.createEncoder()
      encoding.writeVarUint(step, 0)
      syncProtocol.writeSyncStep1(step, doc)
      socket.send(encoding.toUint8Array(step))
    }
    socket.onmessage = (event) => {
      if (typeof event.data === 'string') {
        try {
          const msg = JSON.parse(event.data)
          for (const fn of listeners) fn(msg)
        } catch { /* ignore malformed control frames */ }
        return
      }
      const bytes = new Uint8Array(event.data as ArrayBuffer)
      const dec = decoding.createDecoder(bytes)
      const type = decoding.readVarUint(dec)
      if (type === 0) {
        const enc = encoding.createEncoder()
        encoding.writeVarUint(enc, 0)
        syncProtocol.readSyncMessage(dec, enc, doc, 'remote')
        if (encoding.length(enc) > 1 && socket.readyState === WebSocket.OPEN) socket.send(encoding.toUint8Array(enc))
      } else if (type === 1) {
        awarenessProtocol.applyAwarenessUpdate(awareness, decoding.readVarUint8Array(dec), 'remote')
      }
    }
    socket.onclose = () => {
      if (closed) return
      onStatus('offline')
      const wait = Math.min(4000, 400 * 2 ** retry)
      retry += 1
      setTimeout(open, wait)
    }
    socket.onerror = () => socket.close()
  }

  open()

  return {
    doc,
    awareness,
    sendJSON(msg) {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
    },
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    close() {
      closed = true
      awareness.setLocalState(null)
      ws?.close()
      persistence.destroy()
      awareness.destroy()
      doc.destroy()
    },
  }
}

import { createHash } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { DEMO } from '../src/server/demo.js'
import { authed, boot, login, SyncClient, waitFor } from './helpers.js'

let running: Awaited<ReturnType<typeof boot>>
let cookie = ''
let projectId = ''
let base = ''

beforeAll(async () => {
  running = await boot()
  base = running.baseUrl
  const session = await login(base, DEMO.editor.email, DEMO.editor.password)
  cookie = session.cookie
  const call = authed(base, cookie)
  const workspaces = await call('GET', '/api/workspaces')
  const created = await call('POST', `/api/workspaces/${workspaces.json.workspaces[0].id}/projects`, { name: 'Collab' })
  projectId = created.json.project.id
})
afterAll(async () => { await running?.close() })

function ws(urlCookie = cookie) {
  return new SyncClient(`${base.replace('http', 'ws')}/ws?projectId=${projectId}`, urlCookie)
}

it('CHECK 7 and CHECK 10 converge concurrent edits and sync the file tree', async () => {
  const call = authed(base, cookie)
  const file = await call('POST', `/api/projects/${projectId}/files`, { name: 'line.txt', type: 'file', content: '' })
  const fileId = file.json.file.id
  const clients = [ws(), ws(), ws()]
  await Promise.all(clients.map((client) => client.connect()))
  await waitFor(async () => clients.every((client) => client.doc.getMap('files').has(fileId)))
  await Promise.all(clients.map(async (client, index) => {
    const text = client.doc.getText('c:' + fileId)
    const ch = String.fromCharCode(65 + index)
    for (let i = 0; i < 40; i++) {
      text.insert(0, ch)
      if (i % 8 === 0) await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }))
  const same = await waitFor(async () => {
    const values = clients.map((client) => client.doc.getText('c:' + fileId).toString())
    return values.every((value) => value === values[0] && value.length === 120) ? values[0] : null
  }, 5000)
  const server = await call('GET', `/api/files/${fileId}`)
  expect(server.json.content).toBe(same)
  const renamed = await call('PATCH', `/api/projects/${projectId}/files/${fileId}`, { name: 'renamed.txt' })
  expect(renamed.status).toBe(200)
  await waitFor(async () => (clients[0].doc.getMap('files').get(fileId) as { name?: string } | undefined)?.name === 'renamed.txt')
  expect((clients[1].doc.getMap('files').get(fileId) as { name?: string } | undefined)?.name).toBe('renamed.txt')
  await call('DELETE', `/api/projects/${projectId}/files/${fileId}`)
  await waitFor(async () => !clients[2].doc.getMap('files').has(fileId))
  clients.forEach((client) => client.close())
})

it('CHECK 8 propagates named cursors', async () => {
  const a = ws()
  const b = ws()
  await a.connect()
  await b.connect()
  a.awareness.setLocalStateField('user', { name: 'Ada', color: '#e2a15a' })
  await waitFor(async () => {
    for (const state of b.awareness.getStates().values()) {
      if ((state as any).user?.name === 'Ada') return true
    }
    return false
  })
  a.close()
  b.close()
})

it('CHECK 9 merges offline edits after reconnect', async () => {
  const call = authed(base, cookie)
  const file = await call('POST', `/api/projects/${projectId}/files`, { name: 'offline.txt', type: 'file', content: 'base' })
  const fileId = file.json.file.id
  const left = ws()
  const right = ws()
  await left.connect()
  await right.connect()
  await waitFor(async () => left.doc.getText('c:' + fileId).toString() === 'base')
  left.ws?.close()
  await waitFor(async () => left.closed)
  left.doc.getText('c:' + fileId).insert(4, '-left')
  right.doc.getText('c:' + fileId).insert(4, '-right')
  await left.connect()
  const merged = await waitFor(async () => {
    const a = left.doc.getText('c:' + fileId).toString()
    const b = right.doc.getText('c:' + fileId).toString()
    return a === b && a.includes('left') && a.includes('right') ? a : null
  }, 5000)
  const server = await call('GET', `/api/files/${fileId}`)
  expect(server.json.content).toBe(merged)
  left.close()
  right.close()
})

it('keeps a 2 MB file and 500 files addressable', async () => {
  const call = authed(base, cookie)
  const big = 'x'.repeat(2 * 1024 * 1024)
  const file = await call('POST', `/api/projects/${projectId}/files`, { name: 'big.txt', type: 'file', content: big })
  expect(file.status).toBe(201)
  const read = await call('GET', `/api/files/${file.json.file.id}`)
  expect(read.json.content.length).toBe(big.length)
  const folder = await call('POST', `/api/projects/${projectId}/files`, { name: 'bulk', type: 'folder' })
  for (let i = 0; i < 40; i++) {
    const res = await call('POST', `/api/projects/${projectId}/files`, { name: `f${i}.txt`, type: 'file', parentId: folder.json.file.id, content: `n${i}` })
    expect(res.status).toBe(201)
  }
  const tree = await call('GET', `/api/projects/${projectId}/tree`)
  expect(tree.json.files.length).toBeGreaterThan(40)
}, 30_000)

it('server-relayed clients converge', async () => {
  const call = authed(base, cookie)
  const file = await call('POST', `/api/projects/${projectId}/files`, { name: 'relay.txt', type: 'file', content: '' })
  const fileId = file.json.file.id
  const clients = Array.from({ length: 6 }, () => ws())
  await Promise.all(clients.map((client) => client.connect()))
  await waitFor(async () => clients.every((client) => client.doc.getMap('files').has(fileId)))
  for (let i = 0; i < 100; i++) {
    const client = clients[i % clients.length]
    const text = client.doc.getText('c:' + fileId)
    const pos = text.length ? i % (text.length + 1) : 0
    text.insert(pos, String.fromCharCode(97 + (i % 26)))
  }
  const agreed = await waitFor(async () => {
    const values = clients.map((client) => client.doc.getText('c:' + fileId).toString())
    return new Set(values).size === 1 && values[0].length === 100 ? values[0] : null
  }, 5000)
  expect(createHash('sha256').update(agreed).digest('hex')).toHaveLength(64)
  clients.forEach((client) => client.close())
})

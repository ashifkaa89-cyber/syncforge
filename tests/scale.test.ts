import { expect, it } from 'vitest'
import { DEMO } from '../src/server/demo.js'
import { authed, boot, login, SyncClient, waitFor } from './helpers.js'

it('CHECK 13 converges clients connected to two sync instances', async () => {
  const dataDir = (await import('node:fs')).mkdtempSync((await import('node:path')).join((await import('node:os')).tmpdir(), 'sf-scale-'))
  const a = await boot({ dataDir, seed: true })
  const b = await boot({ dataDir, seed: true, peerUrls: [a.baseUrl] })
  a.hub.setPeers([b.baseUrl])
  try {
    const session = await login(a.baseUrl, DEMO.editor.email, DEMO.editor.password)
    const call = authed(a.baseUrl, session.cookie)
    const workspaces = await call('GET', '/api/workspaces')
    const project = await call('POST', `/api/workspaces/${workspaces.json.workspaces[0].id}/projects`, { name: 'Scaled' })
    const file = await call('POST', `/api/projects/${project.json.project.id}/files`, { name: 'shared.txt', type: 'file', content: 'start' })
    const left = new SyncClient(`${a.baseUrl.replace('http', 'ws')}/ws?projectId=${project.json.project.id}`, session.cookie)
    const right = new SyncClient(`${b.baseUrl.replace('http', 'ws')}/ws?projectId=${project.json.project.id}`, session.cookie)
    await left.connect()
    await right.connect()
    await waitFor(async () => right.doc.getText('c:' + file.json.file.id).toString() === 'start')
    left.doc.getText('c:' + file.json.file.id).insert(5, '-A')
    right.doc.getText('c:' + file.json.file.id).insert(5, '-B')
    const merged = await waitFor(async () => {
      const x = left.doc.getText('c:' + file.json.file.id).toString()
      const y = right.doc.getText('c:' + file.json.file.id).toString()
      return x === y && x.includes('-A') && x.includes('-B') ? x : null
    }, 5000)
    expect(merged).toContain('start')
    left.close()
    right.close()
  } finally {
    await a.close()
    await b.close()
  }
})

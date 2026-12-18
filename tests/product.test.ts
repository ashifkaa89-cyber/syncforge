import { afterAll, beforeAll, expect, it } from 'vitest'
import * as Y from 'yjs'
import { DEMO } from '../src/server/demo.js'
import { authed, boot, login, sse, SyncClient, waitFor } from './helpers.js'

let running: Awaited<ReturnType<typeof boot>>
let owner: ReturnType<typeof authed>
let editor: ReturnType<typeof authed>
let ownerCookie = ''
let editorCookie = ''
let projectId = ''
let workspaceId = ''

beforeAll(async () => {
  running = await boot()
  const ownerSession = await login(running.baseUrl, DEMO.owner.email, DEMO.owner.password)
  const editorSession = await login(running.baseUrl, DEMO.editor.email, DEMO.editor.password)
  ownerCookie = ownerSession.cookie
  editorCookie = editorSession.cookie
  owner = authed(running.baseUrl, ownerCookie)
  editor = authed(running.baseUrl, editorCookie)
  const workspaces = await owner('GET', '/api/workspaces')
  workspaceId = workspaces.json.workspaces[0].id
  const projects = await owner('GET', `/api/workspaces/${workspaceId}/projects`)
  projectId = projects.json.projects.find((project: any) => project.name === 'Starter').id
})
afterAll(async () => { await running?.close() })

it('CHECK 24 cites a file that is not open, and CHECK 25 sees a new function', async () => {
  const tree = await editor('GET', `/api/projects/${projectId}/tree`)
  const main = tree.json.files.find((file: any) => file.path === 'src/main.py')
  const chat = await sse(running.baseUrl, editorCookie, `/api/projects/${projectId}/ai/chat`, {
    message: 'What does the greet function do?',
    openFileId: main.id,
  })
  expect(chat.status).toBe(200)
  const tokens = chat.events.filter((event) => event.event === 'token')
  expect(tokens.length).toBeGreaterThan(3)
  const citations = chat.events.filter((event) => event.event === 'citation')
  expect(citations.some((event) => String(event.data.path).includes('utils.py'))).toBe(true)
  const text = tokens.map((event) => event.data.t).join('')
  expect(text).toMatch(/utils\.py/)
  expect(text).toMatch(/greet/)

  const fresh = await editor('POST', `/api/projects/${projectId}/files`, {
    name: 'fresh.py',
    parentId: tree.json.files.find((file: any) => file.path === 'src').id,
    type: 'file',
    content: 'def brandNewFunction():\n    """Return the answer added moments ago."""\n    return 42\n',
  })
  expect(fresh.status).toBe(201)
  await new Promise((resolve) => setTimeout(resolve, 400))
  const next = await sse(running.baseUrl, editorCookie, `/api/projects/${projectId}/ai/chat`, {
    message: 'What does brandNewFunction do?',
    openFileId: main.id,
  })
  expect(next.events.some((event) => event.event === 'citation' && String(event.data.path).includes('fresh.py'))).toBe(true)
})

it('CHECK 26 streams tokens and CHECK 27 previews then applies a suggestion for everyone', async () => {
  const tree = await editor('GET', `/api/projects/${projectId}/tree`)
  const utils = tree.json.files.find((file: any) => file.path === 'src/utils.py')
  const peer = new SyncClient(`${running.baseUrl.replace('http', 'ws')}/ws?projectId=${projectId}`, ownerCookie)
  await peer.connect()
  await waitFor(async () => peer.doc.getMap('files').has(utils.id))
  const chat = await sse(running.baseUrl, editorCookie, `/api/projects/${projectId}/ai/chat`, {
    message: 'Suggest a comment at the top of the greet helper.',
    openFileId: utils.id,
  })
  expect(chat.events.filter((event) => event.event === 'token').length).toBeGreaterThan(1)
  const suggestion = chat.events.find((event) => event.event === 'suggestion')
  expect(suggestion?.data.patch).toContain('Pair note')
  const preview = await editor('POST', `/api/projects/${projectId}/ai/preview`, suggestion.data)
  expect(preview.json.patch).toContain('+')
  expect(preview.json.after.startsWith('# Pair note')).toBe(true)
  const before = peer.doc.getText('c:' + utils.id).toString()
  expect(before.startsWith('# Pair note')).toBe(false)
  const applied = await editor('POST', `/api/projects/${projectId}/ai/apply`, suggestion.data)
  expect(applied.status).toBe(200)
  await waitFor(async () => peer.doc.getText('c:' + utils.id).toString().startsWith('# Pair note'))
  peer.close()
})

it('CHECK 28 explains a failed run and CHECK 29 completes within 600 ms', async () => {
  const file = await editor('POST', `/api/projects/${projectId}/files`, { name: 'bad.py', type: 'file', content: 'print(1/0)\n' })
  const started = await editor('POST', `/api/projects/${projectId}/run`, { fileId: file.json.file.id })
  const run = await waitFor(async () => {
    const current = await editor('GET', `/api/runs/${started.json.runId}`)
    return current.json.run.status === 'running' ? null : current.json.run
  })
  expect(run.output).toMatch(/ZeroDivisionError/)
  const explained = await sse(running.baseUrl, editorCookie, `/api/projects/${projectId}/ai/explain`, { runId: run.id })
  const text = explained.events.filter((event) => event.event === 'token').map((event) => event.data.t).join('')
  expect(text).toMatch(/ZeroDivisionError/)
  const samples: number[] = []
  for (let i = 0; i < 11; i++) {
    const t0 = performance.now()
    const res = await editor('POST', `/api/projects/${projectId}/ai/complete`, { fileId: file.json.file.id, before: 'print(1/0)\nprint(' })
    samples.push(performance.now() - t0)
    expect(res.status).toBe(200)
    expect(typeof res.json.completion).toBe('string')
  }
  samples.sort((a, b) => a - b)
  expect(samples[5]).toBeLessThan(600)
})

it('CHECK 30 replays keystrokes with authors and CHECK 31 restores without deleting history', async () => {
  const project = await editor('POST', `/api/workspaces/${workspaceId}/projects`, { name: 'History' })
  const id = project.json.project.id
  const file = await editor('POST', `/api/projects/${id}/files`, { name: 'story.txt', type: 'file', content: 'one' })
  const summary1 = await editor('GET', `/api/projects/${id}/history/summary`)
  const seq1 = summary1.json.maxSeq
  await editor('PUT', `/api/projects/${id}/files/${file.json.file.id}/content`, { content: 'two' })
  const summary2 = await editor('GET', `/api/projects/${id}/history/summary`)
  expect(summary2.json.count).toBeGreaterThan(summary1.json.count)
  const frame = await editor('GET', `/api/projects/${id}/history?seq=${seq1}`)
  expect(frame.json.authorColor).toMatch(/^#/)
  expect(frame.json.files.find((item: any) => item.name === 'story.txt').content).toBe('one')
  const checkpoint = await editor('POST', `/api/projects/${id}/checkpoints`, { name: 'Before restore' })
  const restored = await editor('POST', `/api/projects/${id}/restore`, { seq: seq1 })
  expect(restored.json.updatesAfter).toBeGreaterThan(restored.json.updatesBefore)
  const live = await editor('GET', `/api/files/${file.json.file.id}`)
  expect(live.json.content).toBe('one')
  const old = await editor('GET', `/api/projects/${id}/history?seq=${seq1}`)
  expect(old.json.files.find((item: any) => item.name === 'story.txt').content).toBe('one')
  const again = await editor('POST', `/api/projects/${id}/restore`, { checkpointId: checkpoint.json.checkpoint.id })
  expect(again.status).toBe(200)
})

it('CHECK 32 branches and merges with a three-way diff', async () => {
  const project = await editor('POST', `/api/workspaces/${workspaceId}/projects`, { name: 'Branching' })
  const id = project.json.project.id
  const file = await editor('POST', `/api/projects/${id}/files`, { name: 'note.txt', type: 'file', content: 'a\nb\nc\n' })
  const summary = await editor('GET', `/api/projects/${id}/history/summary`)
  const branch = await editor('POST', `/api/projects/${id}/branch`, { name: 'feature', seq: summary.json.maxSeq })
  await editor('PUT', `/api/projects/${id}/files/${file.json.file.id}/content`, { content: 'A\nb\nc\n' })
  const branchTree = await editor('GET', `/api/projects/${branch.json.project.id}/tree`)
  const branchFile = branchTree.json.files.find((item: any) => item.name === 'note.txt')
  await editor('PUT', `/api/projects/${branch.json.project.id}/files/${branchFile.id}/content`, { content: 'a\nb\nC\n' })
  const preview = await editor('GET', `/api/projects/${id}/merge-preview?branchId=${branch.json.project.id}`)
  const note = preview.json.files.find((item: any) => item.path === 'note.txt')
  expect(note.conflict).toBe(false)
  expect(note.merged).toBe('A\nb\nC\n')
  expect(note.base).toContain('a\nb\nc')
  const merged = await editor('POST', `/api/projects/${id}/merge`, { branchId: branch.json.project.id })
  expect(merged.status).toBe(200)
  const live = await editor('GET', `/api/files/${file.json.file.id}?projectId=${id}`)
  expect(live.json.content).toBe('A\nb\nC\n')
})

it('CHECK 33 keeps a comment anchored and CHECK 34 notifies a mention', async () => {
  const project = await editor('POST', `/api/workspaces/${workspaceId}/projects`, { name: 'Review' })
  const id = project.json.project.id
  const content = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join('\n')
  const file = await editor('POST', `/api/projects/${id}/files`, { name: 'review.txt', type: 'file', content })
  const index = content.split('\n').slice(0, 24).join('\n').length + 1
  const thread = await editor('POST', `/api/projects/${id}/comments`, { fileId: file.json.file.id, index, body: '@Owner please look at this line' })
  expect(thread.json.thread.line).toBe(25)
  const room = running.hub.getRoom(id)
  room.doc.getText('c:' + file.json.file.id).insert(0, `${'inserted\n'.repeat(20)}`)
  const after = await editor('GET', `/api/projects/${id}/comments`)
  expect(after.json.threads[0].line).toBe(45)
  await editor('POST', `/api/comments/${thread.json.thread.id}/resolve`)
  const reopened = await editor('POST', `/api/comments/${thread.json.thread.id}/reopen`)
  expect(reopened.status).toBe(200)
  const notes = await owner('GET', '/api/notifications')
  expect(notes.json.notifications.some((note: any) => note.body.includes('@Owner') || note.body.includes('mentioned'))).toBe(true)
})

it('CHECK 35 imports a public GitHub repo and exports a zip', async () => {
  const project = await editor('POST', `/api/workspaces/${workspaceId}/projects`, { name: 'Import' })
  const imported = await editor('POST', `/api/projects/${project.json.project.id}/import`, { url: 'https://github.com/octocat/Hello-World' })
  expect(imported.status).toBe(200)
  expect(imported.json.imported).toBeGreaterThan(0)
  const res = await fetch(running.baseUrl + `/api/projects/${project.json.project.id}/export`, { headers: { cookie: editorCookie } })
  expect(res.status).toBe(200)
  const bytes = Buffer.from(await res.arrayBuffer())
  expect(bytes.subarray(0, 2).toString()).toBe('PK')
}, 40_000)

it('CHECK 36 shows dashboard and audit data to the owner only', async () => {
  const dash = await owner('GET', `/api/workspaces/${workspaceId}/dashboard`)
  expect(dash.status).toBe(200)
  expect(dash.json.runsToday).toBeGreaterThan(0)
  expect(dash.json.storageBytes).toBeGreaterThan(0)
  expect(dash.json.aiTokensUsed).toBeGreaterThan(0)
  const audit = await owner('GET', `/api/workspaces/${workspaceId}/audit`)
  expect(audit.json.events.some((event: any) => event.action === 'run.start' || event.action === 'run.finish')).toBe(true)
  const hidden = await editor('GET', `/api/workspaces/${workspaceId}/dashboard`)
  expect(hidden.status).toBe(403)
})

it('rejects AI calls once the workspace token budget is spent', async () => {
  await owner('PATCH', `/api/workspaces/${workspaceId}`, { aiTokenBudget: 1 })
  const blocked = await editor('POST', `/api/projects/${projectId}/ai/chat`, { message: 'hello again' })
  expect(blocked.status).toBe(402)
  await owner('PATCH', `/api/workspaces/${workspaceId}`, { aiTokenBudget: 200000 })
  void Y
})

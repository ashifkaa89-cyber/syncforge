import fs from 'node:fs'
import * as Y from 'yjs'
import { DEMO } from '../src/server/demo.js'
import { authed, boot, login, SyncClient, waitFor } from '../tests/helpers.js'

const clientsN = Number(process.env.LOAD_CLIENTS || 50)
const seconds = Number(process.env.LOAD_SECONDS || 60)
const editsPerSec = Number(process.env.LOAD_RATE || 5)

const running = await boot()
const session = await login(running.baseUrl, DEMO.editor.email, DEMO.editor.password)
const call = authed(running.baseUrl, session.cookie)
const workspaces = await call('GET', '/api/workspaces')
const project = await call('POST', `/api/workspaces/${workspaces.json.workspaces[0].id}/projects`, { name: `Load ${Date.now()}` })
const file = await call('POST', `/api/projects/${project.json.project.id}/files`, { name: 'load.txt', type: 'file', content: 'seed\n' })
const projectId = project.json.project.id
const fileId = file.json.file.id
const url = `${running.baseUrl.replace('http', 'ws')}/ws?projectId=${projectId}`

const samples: number[] = []
const observer = new SyncClient(url, session.cookie)
await observer.connect()
observer.doc.getMap('bench').observe((event) => {
  event.keysChanged.forEach((key) => {
    const sent = observer.doc.getMap('bench').get(key) as number | undefined
    if (typeof sent === 'number') samples.push(Date.now() - sent)
  })
})

const clients = Array.from({ length: clientsN }, () => new SyncClient(url, session.cookie))
await Promise.all(clients.map((client) => client.connect()))
await waitFor(async () => clients.every((client) => client.doc.getText('c:' + fileId).toString().includes('seed')), 10_000)

const started = Date.now()
const end = started + seconds * 1000
let sent = 0
await Promise.all(clients.map(async (client, index) => {
  const text = client.doc.getText('c:' + fileId)
  const marks = client.doc.getMap('bench')
  let n = 0
  while (Date.now() < end) {
    const key = `${index}-${n}`
    const at = Date.now()
    client.doc.transact(() => {
      text.insert(text.length, 'a')
      marks.set(key, at)
    })
    sent++
    n++
    await new Promise((resolve) => setTimeout(resolve, Math.round(1000 / editsPerSec)))
  }
}))
await new Promise((resolve) => setTimeout(resolve, 1000))
const agreed = new Set(clients.map((client) => client.doc.getText('c:' + fileId).toString())).size === 1
const server = await call('GET', `/api/files/${fileId}?projectId=${projectId}`)
const serverMatches = server.json.content === clients[0].doc.getText('c:' + fileId).toString()
samples.sort((a, b) => a - b)
const pct = (p: number) => samples.length ? samples[Math.min(samples.length - 1, Math.floor((samples.length - 1) * p))] : null
const report = {
  clients: clientsN,
  seconds,
  editsPerSec,
  sent,
  samples: samples.length,
  p50: pct(0.5),
  p95: pct(0.95),
  p99: pct(0.99),
  max: samples.at(-1) ?? null,
  agreed,
  serverMatches,
  serverBytes: server.json.content?.length || 0,
}
fs.mkdirSync('reports', { recursive: true })
fs.writeFileSync('reports/load-test.json', JSON.stringify(report, null, 2))
console.log(JSON.stringify(report, null, 2))
clients.forEach((client) => client.close())
observer.close()
await running.close()
void Y
process.exit(report.p95 != null && report.p95 < 100 && agreed && serverMatches ? 0 : 1)

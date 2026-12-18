import fs from 'node:fs'
import { DEMO } from '../src/server/demo.js'
import { authed, boot, login, SyncClient, waitFor } from '../tests/helpers.js'

const seconds = Number(process.env.SAME_LINE_SECONDS || 60)
const running = await boot()
const session = await login(running.baseUrl, DEMO.editor.email, DEMO.editor.password)
const call = authed(running.baseUrl, session.cookie)
const workspaces = await call('GET', '/api/workspaces')
const project = await call('POST', `/api/workspaces/${workspaces.json.workspaces[0].id}/projects`, { name: 'Same line' })
const file = await call('POST', `/api/projects/${project.json.project.id}/files`, { name: 'line.txt', type: 'file', content: '' })
const url = `${running.baseUrl.replace('http', 'ws')}/ws?projectId=${project.json.project.id}`
const clients = [0, 1, 2].map(() => new SyncClient(url, session.cookie))
await Promise.all(clients.map((client) => client.connect()))
const fileId = file.json.file.id
await waitFor(async () => clients.every((client) => client.doc.getMap('files').has(fileId)))
const end = Date.now() + seconds * 1000
await Promise.all(clients.map(async (client, index) => {
  const text = client.doc.getText('c:' + fileId)
  const ch = String.fromCharCode(65 + index)
  while (Date.now() < end) {
    text.insert(0, ch)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}))
const values = clients.map((client) => client.doc.getText('c:' + fileId).toString())
const server = await call('GET', `/api/files/${fileId}?projectId=${project.json.project.id}`)
const report = {
  seconds,
  lengths: values.map((value) => value.length),
  identical: new Set(values).size === 1 && values[0] === server.json.content,
  serverLength: server.json.content.length,
}
fs.mkdirSync('reports', { recursive: true })
fs.writeFileSync('reports/same-line.json', JSON.stringify(report, null, 2))
console.log(JSON.stringify(report))
clients.forEach((client) => client.close())
await running.close()
process.exit(report.identical ? 0 : 1)

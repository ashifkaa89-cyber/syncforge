import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { DEMO } from '../src/server/demo.js'
import { authed, login } from './helpers.js'

function spawnServer(dataDir: string) {
  return new Promise<{ child: ChildProcess; port: number }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--experimental-sqlite', '--import', 'tsx', 'src/server/index.ts'], {
      cwd: path.resolve('tests/..'),
      env: {
        ...process.env,
        PORT: '0',
        HOST: '127.0.0.1',
        DATA_DIR: dataDir,
        BCRYPT_ROUNDS: '4',
        SEED_DEMO: 'true',
        AI_STREAM_DELAY_MS: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let buf = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('server did not start: ' + buf.slice(-500)))
    }, 20_000)
    const onData = (chunk: Buffer) => {
      buf += chunk.toString()
      const match = buf.match(/SYNCFORGE_READY (\d+)/)
      if (match) {
        clearTimeout(timer)
        resolve({ child, port: Number(match[1]) })
      }
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
  })
}

it('CHECK 14 keeps acknowledged edits after the server is killed', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-kill-'))
  const first = await spawnServer(dataDir)
  try {
    const base = `http://127.0.0.1:${first.port}`
    const session = await login(base, DEMO.editor.email, DEMO.editor.password)
    const call = authed(base, session.cookie)
    const workspaces = await call('GET', '/api/workspaces')
    const project = await call('POST', `/api/workspaces/${workspaces.json.workspaces[0].id}/projects`, { name: 'Durable' })
    const file = await call('POST', `/api/projects/${project.json.project.id}/files`, { name: 'kept.txt', type: 'file', content: 'acknowledged' })
    expect(file.status).toBe(201)
    const seen = await call('GET', `/api/files/${file.json.file.id}`)
    expect(seen.json.content).toBe('acknowledged')
  } finally {
    first.child.kill('SIGKILL')
  }
  await new Promise((resolve) => first.child.once('exit', resolve))
  const second = await spawnServer(dataDir)
  try {
    const base = `http://127.0.0.1:${second.port}`
    const session = await login(base, DEMO.editor.email, DEMO.editor.password)
    const call = authed(base, session.cookie)
    const workspaces = await call('GET', '/api/workspaces')
    const projects = await call('GET', `/api/workspaces/${workspaces.json.workspaces[0].id}/projects`)
    const project = projects.json.projects.find((item: any) => item.name === 'Durable')
    const tree = await call('GET', `/api/projects/${project.id}/tree`)
    const file = tree.json.files.find((item: any) => item.name === 'kept.txt')
    const read = await call('GET', `/api/files/${file.id}`)
    expect(read.json.content).toBe('acknowledged')
  } finally {
    second.child.kill('SIGKILL')
  }
}, 40_000)

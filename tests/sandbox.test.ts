import { afterAll, beforeAll, expect, it } from 'vitest'
import { DEMO } from '../src/server/demo.js'
import { authed, boot, login, SyncClient, waitFor } from './helpers.js'

let running: Awaited<ReturnType<typeof boot>>
let call: ReturnType<typeof authed>
let projectId = ''
let editorCookie = ''

beforeAll(async () => {
  process.env.SYNCFORGE_SENTINEL = 'supersecret'
  running = await boot()
  const session = await login(running.baseUrl, DEMO.editor.email, DEMO.editor.password)
  editorCookie = session.cookie
  call = authed(running.baseUrl, editorCookie)
  const workspaces = await call('GET', '/api/workspaces')
  const project = await call('POST', `/api/workspaces/${workspaces.json.workspaces[0].id}/projects`, { name: 'Runners' })
  projectId = project.json.project.id
})
afterAll(async () => { await running?.close() })

async function runFile(name: string, content: string, extra: Record<string, unknown> = {}) {
  const file = await call('POST', `/api/projects/${projectId}/files`, { name, type: 'file', content })
  expect(file.status).toBe(201)
  const started = await call('POST', `/api/projects/${projectId}/run`, { fileId: file.json.file.id, ...extra })
  expect(started.status).toBe(202)
  const run = await waitFor(async () => {
    const current = await call('GET', `/api/runs/${started.json.runId}`)
    return current.json.run.status === 'running' ? null : current.json.run
  }, 20_000)
  return run
}

it('CHECK 15 runs hello world in all six languages', async () => {
  const samples: Array<[string, string, string]> = [
    ['hello.py', 'print("hello-py")\n', 'hello-py'],
    ['hello.js', 'console.log("hello-js")\n', 'hello-js'],
    ['hello.ts', 'const message: string = "hello-ts"\nconsole.log(message)\n', 'hello-ts'],
    ['Main.java', 'public class Main { public static void main(String[] args) { System.out.println("hello-java"); } }\n', 'hello-java'],
    ['hello.cpp', '#include <iostream>\nint main(){ std::cout << "hello-cpp\\n"; }\n', 'hello-cpp'],
    ['hello.go', 'package main\nimport "fmt"\nfunc main(){ fmt.Println("hello-go") }\n', 'hello-go'],
  ]
  for (const [name, content, expectOut] of samples) {
    const run = await runFile(name, content)
    expect(run.status, `${name} ${run.message} ${run.output}`).toBe('exited')
    expect(run.output).toContain(expectOut)
    expect(run.durationMs).toBeLessThan(2000)
  }
}, 40_000)

it('CHECK 16 contains a fork bomb and the server stays healthy', async () => {
  const run = await runFile('bomb.py', `
import os
n = 0
while True:
    try:
        pid = os.fork()
    except OSError as exc:
        print("contained", n, type(exc).__name__)
        break
    if pid == 0:
        os._exit(0)
    n += 1
    if n > 500:
        print("TOO_MANY")
        break
`)
  expect(run.output).toContain('contained')
  expect(run.output).not.toContain('TOO_MANY')
  const health = await fetch(running.baseUrl + '/health').then((res) => res.json())
  expect(health.ok).toBe(true)
})

it('CHECK 17 kills a tight loop at the CPU limit', async () => {
  const run = await runFile('spin.py', 'while True:\n    pass\n')
  expect(run.status).toBe('killed')
  expect(run.message).toMatch(/CPU time limit exceeded \(10s\)/)
  const health = await fetch(running.baseUrl + '/health').then((res) => res.json())
  expect(health.ok).toBe(true)
}, 30_000)

it('CHECK 18 kills a 1 GB allocation at the memory limit', async () => {
  const run = await runFile('mem.py', 'b=bytearray(1024*1024*1024)\nprint("ALLOC_OK", len(b))\n')
  expect(run.output).not.toContain('ALLOC_OK')
  expect(run.message + run.output).toMatch(/memory limit exceeded \(256 MB\)|MemoryError/i)
})

it('CHECK 19 and CHECK 20 block the network and host files', async () => {
  const net = await runFile('net.py', `
import urllib.request
try:
    urllib.request.urlopen("http://1.1.1.1", timeout=3)
    print("NET_OK")
except Exception as exc:
    print("NET_FAIL", type(exc).__name__)
`)
  expect(net.output).toContain('NET_FAIL')
  expect(net.output).not.toContain('NET_OK')
  const files = await runFile('files.py', `
import os
print("SENTINEL", os.environ.get("SYNCFORGE_SENTINEL", "missing"))
for path in ["/etc/shadow", "/home/ubuntu", "/agent"]:
    try:
        open(path).read(8)
        print("READ_OK", path)
    except Exception as exc:
        print("READ_FAIL", path, type(exc).__name__)
`)
  expect(files.output).toContain('SENTINEL missing')
  expect(files.output).not.toContain('READ_OK')
  expect(files.output).toContain('READ_FAIL /etc/shadow')
}, 20_000)

it('CHECK 21 reads stdin and CHECK 22 streams output to collaborators', async () => {
  const file = await call('POST', `/api/projects/${projectId}/files`, { name: 'echo.py', type: 'file', content: 'print(input())\n' })
  const started = await call('POST', `/api/projects/${projectId}/run`, { fileId: file.json.file.id, stdin: 'ping\n' })
  const run = await waitFor(async () => {
    const current = await call('GET', `/api/runs/${started.json.runId}`)
    return current.json.run.status === 'running' ? null : current.json.run
  })
  expect(run.output).toContain('ping')

  const live = await call('POST', `/api/projects/${projectId}/files`, {
    name: 'live.py',
    type: 'file',
    content: 'import time\nprint("one", flush=True)\ntime.sleep(0.5)\nprint("two", flush=True)\n',
  })
  const owner = await login(running.baseUrl, DEMO.owner.email, DEMO.owner.password)
  const watcher = new SyncClient(`${running.baseUrl.replace('http', 'ws')}/ws?projectId=${projectId}`, owner.cookie)
  await watcher.connect()
  const stream = await call('POST', `/api/projects/${projectId}/run`, { fileId: live.json.file.id })
  const first = await waitFor(async () => watcher.json.find((msg) => msg.type === 'run-output' && String(msg.data).includes('one')) || null, 5000)
  expect(first.data).toContain('one')
  const finished = await waitFor(async () => {
    const current = await call('GET', `/api/runs/${stream.json.runId}`)
    return current.json.run.status === 'running' ? null : current.json.run
  })
  expect(finished.output).toContain('two')
  watcher.close()
})

it('CHECK 23 rate limits rapid runs and caps workspace concurrency', async () => {
  const email = `runner.${Date.now()}@example.com`
  const open = authed(running.baseUrl, '')
  const signup = await open('POST', '/api/auth/signup', { email, password: 'correct-horse', name: 'Runner' })
  await open('POST', '/api/auth/verify', { token: new URL(signup.json.devUrl).searchParams.get('token') })
  const session = await login(running.baseUrl, email, 'correct-horse')
  const user = authed(running.baseUrl, session.cookie)
  const workspace = await user('POST', '/api/workspaces', { name: 'Quota Lab' })
  const project = await user('POST', `/api/workspaces/${workspace.json.workspace.id}/projects`, { name: 'Quota' })
  const file = await user('POST', `/api/projects/${project.json.project.id}/files`, { name: 'ok.py', type: 'file', content: 'print("ok")\n' })
  let limited = 0
  for (let i = 0; i < 21; i++) {
    const res = await user('POST', `/api/projects/${project.json.project.id}/run`, { fileId: file.json.file.id })
    if (res.status === 202) {
      await waitFor(async () => {
        const current = await user('GET', `/api/runs/${res.json.runId}`)
        return current.json.run.status !== 'running'
      }, 10_000)
    } else {
      limited = res.status
      expect(res.json.error).toMatch(/20 runs per minute/)
      break
    }
  }
  expect(limited).toBe(429)

  const sleeper = await call('POST', `/api/projects/${projectId}/files`, { name: 'sleep.py', type: 'file', content: 'import time\ntime.sleep(4)\n' })
  const ids: string[] = []
  for (let i = 0; i < 4; i++) {
    const res = await call('POST', `/api/projects/${projectId}/run`, { fileId: sleeper.json.file.id })
    expect(res.status).toBe(202)
    ids.push(res.json.runId)
  }
  const blocked = await call('POST', `/api/projects/${projectId}/run`, { fileId: sleeper.json.file.id })
  expect(blocked.status).toBe(429)
  for (const id of ids) await call('POST', `/api/runs/${id}/stop`)
}, 40_000)

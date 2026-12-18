import { spawn, execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const here = path.dirname(fileURLToPath(import.meta.url))
const RUNNER = path.resolve(here, '../../sandbox/runner.sh')

export const LIMITS = {
  cpuSec: 10,
  memoryMb: 256,
  memoryKb: 256 * 1024,
  pids: 64,
  outputBytes: 10 * 1024 * 1024,
  wallMs: 60_000,
}

const EXT: Record<string, string> = {
  '.py': 'python',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.java': 'java',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.go': 'go',
}

export function languageFromName(name: string): string | null {
  return EXT[path.extname(name).toLowerCase()] || null
}

export type RunEvents = {
  onStdout?: (chunk: string) => void
  onStderr?: (chunk: string) => void
  onExit?: (result: RunResult) => void
}

export type RunResult = {
  status: 'exited' | 'killed' | 'error'
  exitCode: number | null
  signal: string | null
  message: string
  stdout: string
  stderr: string
  output: string
  cpuMs: number
  memPeakKb: number
  durationMs: number
}

let denyFile = ''
let goCache = ''
let warmed = false

function nodeBin() {
  return process.execPath
}

function ensureDeny() {
  if (denyFile && fs.existsSync(denyFile)) return denyFile
  denyFile = path.join(os.tmpdir(), 'syncforge-deny')
  try { fs.chmodSync(denyFile, 0o600) } catch { /* created below */ }
  fs.writeFileSync(denyFile, '')
  fs.chmodSync(denyFile, 0)
  return denyFile
}

export async function warmGoCache(dir: string) {
  goCache = dir
  fs.mkdirSync(dir, { recursive: true })
  if (warmed) return
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-gowarm-'))
  const src = path.join(srcDir, 'main.go')
  fs.writeFileSync(src, 'package main\nimport "fmt"\nfunc main(){ fmt.Println("ok") }\n')
  const goroot = fs.existsSync('/usr/lib/go-1.22') ? '/usr/lib/go-1.22' : process.env.GOROOT || ''
  await execFileAsync('go', ['build', '-p', '1', '-o', path.join(srcDir, 'out'), src], {
    env: {
      ...process.env,
      GO111MODULE: 'off',
      GOPROXY: 'off',
      GOMAXPROCS: '1',
      GOCACHE: dir,
      GOPATH: path.join(srcDir, 'gopath'),
      GOROOT: goroot,
    },
  })
  warmed = true
  fs.rmSync(srcDir, { recursive: true, force: true })
}

function treeStats(root: number) {
  const procs = new Map<number, { ppid: number; rss: number; cpu: number }>()
  let names: string[] = []
  try {
    names = fs.readdirSync('/proc')
  } catch {
    return { rss: 0, cpuMs: 0 }
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    try {
      const status = fs.readFileSync(`/proc/${name}/status`, 'utf8')
      const ppid = Number(status.match(/PPid:\s+(\d+)/)?.[1] || 0)
      const rss = Number(status.match(/VmRSS:\s+(\d+)/)?.[1] || 0)
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8')
      const end = stat.lastIndexOf(')')
      const parts = stat.slice(end + 2).split(' ')
      const ticks = Number(parts[11] || 0) + Number(parts[12] || 0)
      procs.set(Number(name), { ppid, rss, cpu: ticks })
    } catch {
      /* process exited */
    }
  }
  const children = new Map<number, number[]>()
  for (const [pid, info] of procs) {
    const arr = children.get(info.ppid) || []
    arr.push(pid)
    children.set(info.ppid, arr)
  }
  let rss = 0
  let ticks = 0
  const stack = [root]
  const seen = new Set<number>()
  while (stack.length) {
    const pid = stack.pop()!
    if (seen.has(pid)) continue
    seen.add(pid)
    const info = procs.get(pid)
    if (info) {
      rss += info.rss
      ticks += info.cpu
    }
    for (const child of children.get(pid) || []) stack.push(child)
  }
  const hz = 100
  return { rss, cpuMs: Math.round((ticks / hz) * 1000) }
}

function safeDest(root: string, rel: string) {
  const dest = path.resolve(root, rel)
  const base = path.resolve(root)
  if (dest !== base && !dest.startsWith(base + path.sep)) throw new Error('Path escapes workspace')
  return dest
}

export type ActiveRun = {
  id: string
  kill: (reason: string) => void
  writeStdin: (data: string) => void
  done: Promise<RunResult>
}

export function startSandbox(opts: {
  files: Record<string, string>
  language: string
  entry: string
  stdin?: string
  interactive?: boolean
  wallMs?: number
  events?: RunEvents
}): ActiveRun {
  const job = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-job-'))
  for (const [rel, content] of Object.entries(opts.files)) {
    const dest = safeDest(job, rel)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.writeFileSync(dest, content)
  }
  const deny = ensureDeny()
  const args = [
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    '--clearenv',
    '--ro-bind',
    '/usr',
    '/usr',
    '--symlink',
    'usr/bin',
    '/bin',
    '--symlink',
    'usr/lib',
    '/lib',
    '--symlink',
    'usr/lib64',
    '/lib64',
    '--ro-bind',
    '/etc',
    '/etc',
    '--ro-bind',
    deny,
    '/etc/shadow',
    '--ro-bind',
    deny,
    '/etc/gshadow',
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    '/home',
    '--tmpfs',
    '/root',
    '--tmpfs',
    '/opt',
    '--tmpfs',
    '/var',
    '--tmpfs',
    '/dev/shm',
    '--ro-bind',
    nodeBin(),
    '/opt/node',
    '--ro-bind',
    RUNNER,
    '/opt/runner.sh',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--chdir',
    '/workspace',
    '--setenv',
    'PATH',
    '/opt:/usr/bin:/bin',
    '--setenv',
    'HOME',
    '/tmp',
    '--setenv',
    'TMPDIR',
    '/tmp',
    '--setenv',
    'LANG',
    'C.UTF-8',
  ]
  if (goCache && fs.existsSync(goCache)) {
    args.push('--ro-bind', goCache, '/gocache')
  }
  if (fs.existsSync('/usr/lib/go-1.22')) args.push('--setenv', 'GOROOT', '/usr/lib/go-1.22')
  args.push(
    '--bind',
    job,
    '/workspace',
    '--',
    'prlimit',
    `--cpu=${LIMITS.cpuSec}:${LIMITS.cpuSec + 1}`,
    `--nproc=${LIMITS.pids}:${LIMITS.pids}`,
    '--nofile=256:256',
    '--',
    'bash',
    '/opt/runner.sh',
    opts.language,
    opts.entry,
  )

  const child = spawn('bwrap', args, { stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  let outputBytes = 0
  let reason = ''
  let memPeakKb = 0
  let cpuMs = 0
  let settled = false
  const started = Date.now()
  const wall = opts.wallMs ?? LIMITS.wallMs

  const finish = (result: RunResult) => {
    if (settled) return
    settled = true
    clearInterval(timer)
    clearTimeout(wallTimer)
    fs.rm(job, { recursive: true, force: true }, () => {})
    opts.events?.onExit?.(result)
    resolve(result)
  }

  let resolve: (result: RunResult) => void = () => {}
  const done = new Promise<RunResult>((res) => {
    resolve = res
  })

  const kill = (why: string) => {
    if (reason) return
    reason = why
    try {
      child.kill('SIGKILL')
    } catch {
      /* already gone */
    }
  }

  const take = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
    outputBytes += chunk.length
    const text = chunk.toString('utf8')
    if (stream === 'stdout') {
      if (stdout.length < LIMITS.outputBytes) stdout += text
      opts.events?.onStdout?.(text)
    } else {
      if (stderr.length < LIMITS.outputBytes) stderr += text
      opts.events?.onStderr?.(text)
    }
    if (outputBytes > LIMITS.outputBytes) kill('output')
  }

  child.stdout.on('data', (chunk) => take('stdout', chunk))
  child.stderr.on('data', (chunk) => take('stderr', chunk))
  child.on('error', (err) => {
    finish({
      status: 'error',
      exitCode: null,
      signal: null,
      message: `Failed to start sandbox: ${err.message}`,
      stdout,
      stderr,
      output: stdout + stderr,
      cpuMs,
      memPeakKb,
      durationMs: Date.now() - started,
    })
  })
  child.on('close', (code, signal) => {
    const durationMs = Date.now() - started
    const exitSignal = !signal && code != null && code > 128 ? code - 128 : 0
    const reported = signal || (exitSignal === 24 ? 'SIGXCPU' : exitSignal === 9 ? 'SIGKILL' : '')
    let message = ''
    let status: RunResult['status'] = 'exited'
    if (reason === 'memory' || /MemoryError|OutOfMemoryError|Cannot allocate memory/.test(stderr)) {
      status = 'killed'
      message = `Killed: memory limit exceeded (${LIMITS.memoryMb} MB)`
    } else if (reason === 'output') {
      status = 'killed'
      message = 'Killed: output limit exceeded (10 MB)'
    } else if (reason === 'wall') {
      status = 'killed'
      message = 'Killed: wall-clock limit exceeded'
    } else if (reason === 'stopped') {
      status = 'killed'
      message = 'Stopped'
    } else if (reason === 'cpu' || reported === 'SIGXCPU' || (reported === 'SIGKILL' && cpuMs >= (LIMITS.cpuSec - 1) * 1000)) {
      status = 'killed'
      message = `Killed: CPU time limit exceeded (${LIMITS.cpuSec}s)`
    } else if (reported) {
      status = 'killed'
      message = `Killed by ${reported}`
    } else if (code === 0) {
      message = 'Exited'
    } else {
      message = `Exited with code ${code}`
    }
    if (message && status === 'killed') stderr += (stderr.endsWith('\n') || !stderr ? '' : '\n') + message + '\n'
    finish({
      status,
      exitCode: code,
      signal,
      message,
      stdout,
      stderr,
      output: (stdout + (stderr ? (stdout ? '\n' : '') + stderr : '')).slice(0, LIMITS.outputBytes),
      cpuMs,
      memPeakKb,
      durationMs,
    })
  })

  const timer = setInterval(() => {
    if (!child.pid) return
    const stats = treeStats(child.pid)
    if (stats.rss > memPeakKb) memPeakKb = stats.rss
    if (stats.cpuMs > cpuMs) cpuMs = stats.cpuMs
    if (stats.rss > LIMITS.memoryKb) kill('memory')
  }, 20)

  const wallTimer = setTimeout(() => kill('wall'), wall)

  if (opts.stdin && !opts.interactive) {
    child.stdin.write(opts.stdin)
    child.stdin.end()
  } else if (!opts.interactive) {
    child.stdin.end()
  }

  return {
    id: '',
    kill: (why = 'stopped') => kill(why),
    writeStdin: (data: string) => {
      if (child.stdin.writable) child.stdin.write(data)
    },
    done,
  }
}

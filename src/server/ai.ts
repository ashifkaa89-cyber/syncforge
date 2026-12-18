import { createPatch } from 'diff'
import * as Y from 'yjs'
import { applyLineEdit, filePath, getFileContent, listFiles, previewLineEdit } from '../shared/files.js'
import type { AppDb } from './db.js'
import { id, now } from './util.js'

const DIM = 256

function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[a-z_][a-z0-9_]{1,}/g) || []
}

function hashToken(token: string) {
  let h = 2166136261
  for (const c of token) h = Math.imul(h ^ c.charCodeAt(0), 16777619)
  return h >>> 0
}

export function embed(text: string): Float32Array {
  const vec = new Float32Array(DIM)
  const counts = new Map<string, number>()
  for (const token of tokenize(text)) counts.set(token, (counts.get(token) || 0) + 1)
  for (const [token, count] of counts) {
    const h = hashToken(token)
    const weight = 1 + Math.log(count)
    vec[h % DIM] += weight
    vec[(h >>> 8) % DIM] += weight * 0.5
  }
  let norm = 0
  for (const v of vec) norm += v * v
  norm = Math.sqrt(norm) || 1
  for (let i = 0; i < vec.length; i++) vec[i] /= norm
  return vec
}

function cosine(a: number[], b: number[]) {
  let s = 0
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) s += a[i] * b[i]
  return s
}

type Chunk = {
  id: string
  fileId: string
  path: string
  start: number
  end: number
  content: string
  symbols: string[]
}

function chunkFile(fileId: string, path: string, content: string): Chunk[] {
  const lines = content.split('\n')
  const chunks: Chunk[] = []
  let start = 0
  const flush = (end: number) => {
    if (end <= start) return
    const slice = lines.slice(start, end)
    const text = slice.join('\n')
    if (!text.trim()) {
      start = end
      return
    }
    const symbols = [...text.matchAll(/\b(?:def|function|func|class|type)\s+([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1])
    chunks.push({ id: id(), fileId, path, start: start + 1, end, content: text, symbols })
    start = end
  }
  for (let i = 0; i < lines.length; i++) {
    if (i > start && /^(def |class |function |func |export function |export class |pub fn |type )/ .test(lines[i])) flush(i)
    if (i - start >= 40) flush(i + 1)
  }
  flush(lines.length)
  if (chunks.length === 0 && content.trim()) {
    chunks.push({ id: id(), fileId, path, start: 1, end: Math.max(1, lines.length), content, symbols: [] })
  }
  return chunks
}

export function reindexProject(db: AppDb, projectId: string, doc: Y.Doc) {
  const files = listFiles(doc).filter((f) => f.type === 'file')
  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare('DELETE FROM ai_chunks WHERE project_id=?').run(projectId)
    const insert = db.prepare(
      'INSERT INTO ai_chunks (id, project_id, file_id, path, start_line, end_line, content, embedding, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
    )
    const ts = now()
    for (const file of files) {
      const content = getFileContent(doc, file.id)
      for (const chunk of chunkFile(file.id, file.path, content)) {
        insert.run(chunk.id, projectId, chunk.fileId, chunk.path, chunk.start, chunk.end, chunk.content, JSON.stringify(Array.from(embed(chunk.path + '\n' + chunk.content + '\n' + chunk.symbols.join(' ')))), ts)
      }
    }
    db.exec('COMMIT')
  } catch (err) {
    try { db.exec('ROLLBACK') } catch { /* ignore */ }
    throw err
  }
}

export type Hit = {
  fileId: string
  path: string
  start: number
  end: number
  content: string
  score: number
}

export function retrieve(db: AppDb, projectId: string, query: string, limit = 4): Hit[] {
  const qv = Array.from(embed(query))
  const tokens = new Set(tokenize(query))
  const rows = db.prepare('SELECT file_id, path, start_line, end_line, content, embedding FROM ai_chunks WHERE project_id=?').all(projectId) as any[]
  const ranked = rows.map((row) => {
    const vec = JSON.parse(row.embedding) as number[]
    let score = cosine(qv, vec)
    const symbols = [...String(row.content).matchAll(/\b(?:def|function|func|class)\s+([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1].toLowerCase())
    for (const symbol of symbols) {
      if (tokens.has(symbol)) score += 0.85
    }
    const base = row.path.toLowerCase()
    for (const token of tokens) if (base.includes(token)) score += 0.15
    return {
      fileId: row.file_id as string,
      path: row.path as string,
      start: row.start_line as number,
      end: row.end_line as number,
      content: row.content as string,
      score,
    }
  })
  ranked.sort((a, b) => b.score - a.score)
  return ranked.filter((hit) => hit.score > 0).slice(0, limit)
}

export function localAnswer(query: string, hits: Hit[], openPath?: string) {
  if (hits.length === 0) {
    return {
      text: 'I looked through the whole project and did not find code that matches that question. Try naming a function or file.',
      suggestion: null as null | Suggestion,
    }
  }
  const best = hits[0]
  const others = hits.slice(1, 3)
  const lines = [
    `I searched the project index, not only ${openPath ? `the open file \`${openPath}\`` : 'the active editor'}.`,
    `The strongest match is \`${best.path}\` lines ${best.start}-${best.end}:`,
    '',
    '```',
    best.content.trimEnd(),
    '```',
    '',
    explainChunk(best.content),
  ]
  for (const hit of others) {
    lines.push('', `Also relevant: \`${hit.path}\` lines ${hit.start}-${hit.end}.`)
  }
  let suggestion: Suggestion | null = null
  if (/\b(suggest|rewrite|change|edit|fix|apply|improve|comment)\b/i.test(query)) {
    suggestion = {
      fileId: best.fileId,
      path: best.path,
      startLine: 1,
      endLine: 0,
      replacement: `# Pair note: reviewed ${best.path}\n`,
    }
  }
  return { text: lines.join('\n'), suggestion }
}

function explainChunk(content: string) {
  const fn = content.match(/(?:def|function|func)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)/)
  const doc = content.match(/['"]{3}([\s\S]*?)['"]{3}/) || content.match(/^\s*\/\/\s*(.+)$/m) || content.match(/^\s*#\s*(.+)$/m)
  if (fn) {
    const summary = doc ? doc[1].trim().split('\n')[0] : `It is defined with parameters (${fn[2] || 'none'}).`
    return `\`${fn[1]}\` ${summary}`
  }
  const first = content.trim().split('\n').find((line) => line.trim()) || 'This chunk is project source.'
  return `It contains: ${first.slice(0, 180)}`
}

export type Suggestion = {
  fileId: string
  path: string
  startLine: number
  endLine: number
  replacement: string
}

export function suggestionPatch(doc: Y.Doc, suggestion: Suggestion) {
  const before = getFileContent(doc, suggestion.fileId)
  const after = previewLineEdit(before, suggestion.startLine, suggestion.endLine, suggestion.replacement)
  const patch = createPatch(suggestion.path || filePath(doc, suggestion.fileId), before, after, '', '')
  return { before, after, patch }
}

export function applySuggestion(doc: Y.Doc, suggestion: Suggestion, origin?: unknown) {
  return applyLineEdit(doc, suggestion.fileId, suggestion.startLine, suggestion.endLine, suggestion.replacement, origin)
}

export function completeFromProject(doc: Y.Doc, fileId: string, before: string) {
  const started = performance.now()
  const line = before.split('\n').at(-1) || ''
  if (!line.trim()) return { completion: '', latencyMs: performance.now() - started }
  let best = ''
  for (const file of listFiles(doc)) {
    if (file.type !== 'file') continue
    const content = getFileContent(doc, file.id)
    for (const candidate of content.split('\n')) {
      if (candidate.startsWith(line) && candidate.length > line.length) {
        const rest = candidate.slice(line.length)
        if (!best || (file.id !== fileId && best.length < rest.length)) best = rest
        if (file.id !== fileId && rest.length > 8) {
          best = rest
          break
        }
      }
    }
    if (best && file.id !== fileId) break
  }
  if (!best && line.endsWith('(')) best = ')'
  return { completion: best.slice(0, 240), latencyMs: Math.round((performance.now() - started) * 100) / 100 }
}

export async function* streamText(text: string, delayMs: number) {
  const parts = text.split(/(\s+)/)
  for (const part of parts) {
    if (!part) continue
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs))
    yield part
  }
}

export function estimateTokens(text: string) {
  return Math.max(1, Math.ceil(text.length / 4))
}

export function aiMode() {
  return process.env.OPENAI_API_KEY ? 'openai' : 'local'
}

export async function* streamOpenAI(query: string, hits: Hit[], openPath?: string) {
  const base = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '')
  const model = process.env.OPENAI_MODEL || 'gpt-4o-mini'
  const context = hits
    .map((hit) => `FILE ${hit.path} lines ${hit.start}-${hit.end}\n${hit.content}`)
    .join('\n\n')
  const response = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      stream: true,
      temperature: 0.2,
      messages: [
        {
          role: 'system',
          content:
            'You are SyncForge, a pair programmer. Use the project excerpts, including files that are not open. Cite files as `path` lines start-end. If you propose an edit, describe it clearly.',
        },
        {
          role: 'user',
          content: `Open file: ${openPath || '(none)'}\n\nProject excerpts:\n${context}\n\nQuestion: ${query}`,
        },
      ],
    }),
  })
  if (!response.ok || !response.body) {
    const detail = await response.text().catch(() => '')
    throw new Error(`AI provider ${response.status} ${detail.slice(0, 200)}`)
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  while (true) {
    const step = await reader.read()
    if (step.done) break
    buffer += decoder.decode(step.value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() || ''
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) continue
      const payload = trimmed.slice(5).trim()
      if (payload === '[DONE]') return
      try {
        const json = JSON.parse(payload)
        const token = json.choices?.[0]?.delta?.content
        if (token) yield token as string
      } catch {
        /* ignore keepalives */
      }
    }
  }
}

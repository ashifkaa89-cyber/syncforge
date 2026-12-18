import * as Y from 'yjs'
import { getFileContent, listFiles } from '../shared/files.js'
import { threeWayMerge } from './merge.js'
import type { AppDb } from './db.js'
import type { SyncHub } from './sync.js'
import { colorFor, toBytes } from './util.js'

const cache = new Map<string, { seq: number; doc: Y.Doc }>()

export function maxSeq(db: AppDb, projectId: string) {
  const row = db.prepare('SELECT MAX(seq) AS seq FROM doc_updates WHERE project_id=?').get(projectId) as any
  return Number(row?.seq || 0)
}

export function docAt(db: AppDb, projectId: string, seq: number) {
  const cached = cache.get(projectId)
  let doc: Y.Doc
  let from = 0
  if (cached && cached.seq <= seq) {
    doc = cached.doc
    from = cached.seq
  } else {
    doc = new Y.Doc()
    from = 0
  }
  const rows = db
    .prepare('SELECT seq, payload FROM doc_updates WHERE project_id=? AND seq>? AND seq<=? ORDER BY seq')
    .all(projectId, from, seq) as any[]
  for (const row of rows) Y.applyUpdate(doc, toBytes(row.payload), 'load')
  const reached = rows.length ? Number(rows[rows.length - 1].seq) : from
  cache.set(projectId, { seq: reached, doc })
  const clone = new Y.Doc()
  Y.applyUpdate(clone, Y.encodeStateAsUpdate(doc), 'load')
  return clone
}

function changeRange(before: string, after: string) {
  let start = 0
  const min = Math.min(before.length, after.length)
  while (start < min && before[start] === after[start]) start++
  let endB = before.length
  let endA = after.length
  while (endB > start && endA > start && before[endB - 1] === after[endA - 1]) {
    endB--
    endA--
  }
  return { start, end: endA }
}

export function historyFrame(db: AppDb, projectId: string, seq: number) {
  const row = db.prepare('SELECT seq, author_id, created_at FROM doc_updates WHERE project_id=? AND seq=?').get(projectId, seq) as any
  if (!row) return null
  const prev = docAt(db, projectId, seq - 1)
  const cur = docAt(db, projectId, seq)
  const prevFiles = new Map(listFiles(prev).map((f) => [f.id, f]))
  const curFiles = listFiles(cur)
  let focus: any = null
  for (const file of curFiles) {
    if (file.type !== 'file') continue
    const before = prevFiles.has(file.id) ? getFileContent(prev, file.id) : ''
    const after = getFileContent(cur, file.id)
    if (before !== after) {
      focus = { fileId: file.id, path: file.path, ...changeRange(before, after) }
      break
    }
  }
  const author = row.author_id
    ? (db.prepare('SELECT id, name FROM users WHERE id=?').get(row.author_id) as any)
    : null
  return {
    seq: Number(row.seq),
    authorId: row.author_id,
    authorName: author?.name || 'System',
    authorColor: colorFor(row.author_id || 'system'),
    createdAt: row.created_at,
    focus,
    files: curFiles.map((file) => ({
      id: file.id,
      name: file.name,
      path: file.path,
      parentId: file.parentId,
      type: file.type,
      content: file.type === 'file' ? getFileContent(cur, file.id) : '',
    })),
  }
}

export function textsByPath(doc: Y.Doc) {
  const map = new Map<string, { id: string; text: string; type: string }>()
  for (const file of listFiles(doc)) {
    map.set(file.path, { id: file.id, text: file.type === 'file' ? getFileContent(doc, file.id) : '', type: file.type })
  }
  return map
}

export function mergePreview(db: AppDb, parentId: string, branchId: string) {
  const branch = db.prepare('SELECT * FROM projects WHERE id=?').get(branchId) as any
  if (!branch || branch.parent_project_id !== parentId) return null
  const baseDoc = docAt(db, parentId, Number(branch.branched_from_seq || 0))
  const oursDoc = docAt(db, parentId, maxSeq(db, parentId))
  const theirsDoc = docAt(db, branchId, maxSeq(db, branchId))
  const base = textsByPath(baseDoc)
  const ours = textsByPath(oursDoc)
  const theirs = textsByPath(theirsDoc)
  const paths = new Set([...base.keys(), ...ours.keys(), ...theirs.keys()])
  const files = []
  for (const filePath of [...paths].sort()) {
    if ((ours.get(filePath)?.type || theirs.get(filePath)?.type || base.get(filePath)?.type) === 'folder') continue
    const merged = threeWayMerge(base.get(filePath)?.text || '', ours.get(filePath)?.text || '', theirs.get(filePath)?.text || '')
    files.push({
      path: filePath,
      fileId: ours.get(filePath)?.id || null,
      branchFileId: theirs.get(filePath)?.id || null,
      ...merged,
    })
  }
  return { parentId, branchId, branchedFromSeq: branch.branched_from_seq, files }
}

export function touchHistoryCache(projectId: string) {
  cache.delete(projectId)
}

export function liveRoom(hub: SyncHub, projectId: string) {
  return hub.getRoom(projectId)
}

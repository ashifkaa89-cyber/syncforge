import * as Y from 'yjs'

export type FileMeta = { name: string; parentId: string | null; type: 'file' | 'folder' }
export type FileNode = FileMeta & { id: string; path: string }

export function filesMap(doc: Y.Doc): Y.Map<FileMeta> {
  return doc.getMap('files')
}

export function listFiles(doc: Y.Doc): FileNode[] {
  const metas: Record<string, FileMeta> = {}
  filesMap(doc).forEach((meta, id) => {
    metas[id] = meta
  })
  const pathOf = (id: string) => {
    const parts: string[] = []
    let cur: string | null = id
    const guard = new Set<string>()
    while (cur) {
      if (guard.has(cur)) break
      guard.add(cur)
      const meta = metas[cur]
      if (!meta) break
      parts.push(meta.name)
      cur = meta.parentId
    }
    return parts.reverse().join('/')
  }
  return Object.entries(metas).map(([id, meta]) => ({ id, ...meta, path: pathOf(id) }))
}

export function filePath(doc: Y.Doc, id: string): string {
  return listFiles(doc).find((f) => f.id === id)?.path || ''
}

export function getFileContent(doc: Y.Doc, id: string): string {
  return doc.getText('c:' + id).toString()
}

export function createNode(
  doc: Y.Doc,
  opts: { name: string; parentId: string | null; type: 'file' | 'folder'; content?: string },
  origin?: unknown,
): string {
  const id = crypto.randomUUID()
  doc.transact(() => {
    filesMap(doc).set(id, { name: opts.name, parentId: opts.parentId, type: opts.type })
    if (opts.type === 'file' && opts.content) doc.getText('c:' + id).insert(0, opts.content)
  }, origin)
  return id
}

export function updateMeta(doc: Y.Doc, id: string, patch: Partial<FileMeta>, origin?: unknown) {
  const cur = filesMap(doc).get(id)
  if (!cur) throw new Error('File not found')
  doc.transact(() => {
    filesMap(doc).set(id, { ...cur, ...patch })
  }, origin)
}

export function deleteNode(doc: Y.Doc, id: string, origin?: unknown) {
  const all = listFiles(doc)
  const drop = new Set<string>()
  const mark = (fid: string) => {
    drop.add(fid)
    for (const f of all) if (f.parentId === fid) mark(f.id)
  }
  mark(id)
  doc.transact(() => {
    const files = filesMap(doc)
    for (const fid of drop) {
      files.delete(fid)
      const text = doc.getText('c:' + fid)
      if (text.length) text.delete(0, text.length)
    }
  }, origin)
}

export function setFileContent(doc: Y.Doc, id: string, content: string, origin?: unknown) {
  const text = doc.getText('c:' + id)
  if (text.toString() === content) return
  doc.transact(() => {
    if (text.length) text.delete(0, text.length)
    if (content) text.insert(0, content)
  }, origin)
}

/** 1-based inclusive line range. endLine < startLine inserts at the start of startLine. */
export function lineSpan(text: string, startLine: number, endLine: number): { start: number; end: number } {
  const offsets = [0]
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') offsets.push(i + 1)
  const start = offsets[Math.max(0, startLine - 1)] ?? text.length
  if (endLine < startLine) return { start, end: start }
  const end = endLine >= offsets.length ? text.length : offsets[endLine]
  return { start, end }
}

export function applyLineEdit(
  doc: Y.Doc,
  fileId: string,
  startLine: number,
  endLine: number,
  replacement: string,
  origin?: unknown,
) {
  const text = doc.getText('c:' + fileId)
  const before = text.toString()
  const { start, end } = lineSpan(before, startLine, endLine)
  doc.transact(() => {
    if (end > start) text.delete(start, end - start)
    if (replacement) text.insert(start, replacement)
  }, origin)
  return { before, after: text.toString() }
}

export function previewLineEdit(text: string, startLine: number, endLine: number, replacement: string) {
  const { start, end } = lineSpan(text, startLine, endLine)
  return text.slice(0, start) + replacement + text.slice(end)
}

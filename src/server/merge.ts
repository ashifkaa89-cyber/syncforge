import { diffArrays } from 'diff'

export type MergeFile = {
  path: string
  fileId: string | null
  conflict: boolean
  merged: string
  base: string
  ours: string
  theirs: string
}

type Hunk = { baseStart: number; baseEnd: number; lines: string[] }

function splitLines(text: string): string[] {
  if (!text) return []
  const parts = text.split('\n')
  if (text.endsWith('\n')) parts.pop()
  return parts
}

function joinLines(lines: string[], trailing: boolean) {
  if (lines.length === 0) return ''
  return lines.join('\n') + (trailing ? '\n' : '')
}

function hunks(base: string[], next: string[]): Hunk[] {
  const parts = diffArrays(base, next)
  const out: Hunk[] = []
  let baseIndex = 0
  let i = 0
  while (i < parts.length) {
    const part = parts[i]
    if (!part.added && !part.removed) {
      baseIndex += part.value.length
      i++
      continue
    }
    const start = baseIndex
    const lines: string[] = []
    while (i < parts.length && (parts[i].added || parts[i].removed)) {
      if (parts[i].removed) baseIndex += parts[i].value.length
      if (parts[i].added) lines.push(...parts[i].value)
      i++
    }
    out.push({ baseStart: start, baseEnd: baseIndex, lines })
  }
  return out
}

function overlaps(a: Hunk, b: Hunk) {
  if (a.baseStart === a.baseEnd && b.baseStart === b.baseEnd) return a.baseStart === b.baseStart
  return a.baseStart < b.baseEnd && b.baseStart < a.baseEnd
}

export function threeWayMerge(baseText: string, oursText: string, theirsText: string) {
  const trailing = baseText.endsWith('\n') || oursText.endsWith('\n') || theirsText.endsWith('\n') || baseText === ''
  const base = splitLines(baseText)
  const oursH = hunks(base, splitLines(oursText))
  const theirsH = hunks(base, splitLines(theirsText))
  const out: string[] = []
  let conflict = false
  let bi = 0
  let oi = 0
  let ti = 0
  while (bi < base.length || oi < oursH.length || ti < theirsH.length) {
    const o = oursH[oi]
    const t = theirsH[ti]
    const next = Math.min(o ? o.baseStart : Infinity, t ? t.baseStart : Infinity)
    if (next === Infinity) break
    if (bi < next) {
      out.push(...base.slice(bi, next))
      bi = next
      continue
    }
    const oHere = !!o && o.baseStart === bi
    const tHere = !!t && t.baseStart === bi
    if (oHere && tHere && overlaps(o, t)) {
      const same = o.baseStart === t.baseStart && o.baseEnd === t.baseEnd && o.lines.join('\n') === t.lines.join('\n')
      if (same) {
        out.push(...o.lines)
        bi = o.baseEnd
        oi++
        ti++
      } else {
        conflict = true
        out.push('<<<<<<< current')
        out.push(...o.lines)
        out.push('=======')
        out.push(...t.lines)
        out.push('>>>>>>> branch')
        bi = Math.max(o.baseEnd, t.baseEnd)
        oi++
        ti++
      }
      continue
    }
    if (oHere && (!t || t.baseStart >= o.baseEnd)) {
      out.push(...o.lines)
      bi = o.baseEnd
      oi++
      continue
    }
    if (tHere && (!o || o.baseStart >= t.baseEnd)) {
      out.push(...t.lines)
      bi = t.baseEnd
      ti++
      continue
    }
    if (oHere) {
      out.push(...o.lines)
      bi = o.baseEnd
      oi++
      continue
    }
    if (tHere) {
      out.push(...t.lines)
      bi = t.baseEnd
      ti++
      continue
    }
    break
  }
  if (bi < base.length) out.push(...base.slice(bi))
  return { conflict, merged: joinLines(out, trailing && out.length > 0), base: baseText, ours: oursText, theirs: theirsText }
}
